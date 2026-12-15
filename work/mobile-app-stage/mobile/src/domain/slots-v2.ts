import type { CampusCourse } from './campus-presets.ts';
import { computeShortestPathV2 } from './campus-v2.ts';
import type { CampusProfileV2, DayOverride, MobilityProfile, RestRules, ScheduledBlock, ScheduleUndoEntry, UnifiedEvent } from './contracts.ts';

export type EffectiveDayCourse = CampusCourse & { cancelled?: boolean };

export type DayGapSlot = {
  id: string;
  date: string;
  startMin: number;
  endMin: number;
  fromPlace: string;
  toPlace: string;
  travelMin: number;
  bufferMin: number;
  usableStartMin: number;
  usableEndMin: number;
  usableMin: number;
  hitsLunch: boolean;
  hitsQuietHours: boolean;
};

export type DayGapOptions = {
  bufferMin?: number;
  minGapThresholdMin?: number;
  restRules: RestRules;
};

export type GapSegment = { startMin: number; endMin: number };

export function smoothJustExpiredBlocks<T extends { startMin: number; endMin: number }>(
  blocks: readonly T[], nowMin: number, occupied: readonly GapSegment[] = [],
): { blocks: T[]; skippedPast: number } {
  const ordered = [...blocks].sort((left, right) => left.startMin - right.startMin);
  const first = ordered[0];
  const kept = ordered.filter((block) => block.startMin >= nowMin);
  let skippedPast = ordered.length - kept.length;
  if (!first || first.startMin >= nowMin || first.startMin < nowMin - 5) return { blocks: kept, skippedPast };
  const duration = first.endMin - first.startMin;
  const shifted = { ...first, startMin: nowMin, endMin: nowMin + duration };
  const remaining = [...kept, ...occupied];
  const overlaps = remaining.some((block) => shifted.startMin < block.endMin && block.startMin < shifted.endMin);
  if (!Number.isFinite(duration) || duration <= 0 || overlaps) return { blocks: kept, skippedPast };
  return { blocks: [...kept, shifted].sort((left, right) => left.startMin - right.startMin), skippedPast: skippedPast - 1 };
}

export type PlaceBlockOptions = {
  preferredStartMin?: number;
  autoSplit?: boolean;
  nowIso?: string;
};

export type PlaceBlockResult = { placedBlocks: ScheduledBlock[]; remainingMin: number };

const DAY_START_MIN = 8 * 60;
const DAY_END_MIN = 22 * 60;

function dayNumber(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return null;
  return parsed.getUTCDay() || 7;
}

function validCourseOnDate(course: CampusCourse, date: string, weekday: number): boolean {
  return course.valid_from <= date && date <= course.valid_to && course.weekdays.includes(weekday);
}

export function courseKeyOf(course: CampusCourse, weekday: number | string = [...new Set(course.weekdays)].sort((a, b) => a - b)[0] ?? ''): string {
  return `${(course.title ?? '').trim()}|${weekday}|${course.time}`;
}

export function applyDayOverridesToCourses(
  courses: readonly CampusCourse[],
  date: string,
  overrides: readonly DayOverride[],
): EffectiveDayCourse[] {
  const weekday = dayNumber(date);
  if (weekday === null) return [];
  const result: EffectiveDayCourse[] = [];
  for (const course of courses) {
    if (!validCourseOnDate(course, date, weekday)) continue;
    const override = [...overrides]
      .filter((item) => item.date === date && (item.courseKey === courseKeyOf(course, weekday)
        || (!item.campusId && item.courseKey === courseKeyOf(course))))
      .sort((a, b) => Number(Boolean(a.campusId)) - Number(Boolean(b.campusId))
        || a.updatedAt.localeCompare(b.updatedAt))
      .at(-1);
    if (override?.kind === 'cancel') continue;
    if (override?.kind === 'room_change') {
      result.push({
        ...course,
        delivery: 'offline',
        ...(override.newPlace !== undefined ? { place: override.newPlace } : {}),
        ...(override.newRoom !== undefined ? { room: override.newRoom } : {}),
      });
      continue;
    }
    if (override?.kind === 'online') {
      result.push({ ...course, delivery: 'online' });
      continue;
    }
    result.push({ ...course });
  }
  return result;
}

function clockMinute(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || minute > 59 || (hour === 24 && minute !== 0)) return null;
  return hour * 60 + minute;
}

type LunchNormalization = {
  startMin: number;
  endMin: number;
  lunchStart: string;
  lunchEnd: string;
  corrected: boolean;
  validRange: boolean;
};

function formatClockMinute(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

function normalizeLunchRange(startText: string, endText: string): LunchNormalization | null {
  const start = clockMinute(startText);
  const originalEnd = clockMinute(endText);
  if (start === null || originalEnd === null) return null;
  const corrected = start >= 10 * 60 && originalEnd <= start && originalEnd >= 1 && originalEnd <= 419;
  const end = corrected ? originalEnd + 12 * 60 : originalEnd;
  return {
    startMin: start,
    endMin: end,
    lunchStart: formatClockMinute(start),
    lunchEnd: formatClockMinute(end),
    corrected,
    validRange: end > start && end - start <= 5 * 60,
  };
}

export function normalizeRestRulesLunchV2(restRules: RestRules): RestRules {
  const lunch = normalizeLunchRange(restRules.lunchStart, restRules.lunchEnd);
  return lunch?.corrected ? { ...restRules, lunchStart: lunch.lunchStart, lunchEnd: lunch.lunchEnd } : restRules;
}

function lunchRanges(startText: string, endText: string): GapSegment[] {
  const lunch = normalizeLunchRange(startText, endText);
  return lunch?.validRange
    ? [{ startMin: lunch.startMin, endMin: lunch.endMin }]
    : [];
}

function quietRanges(startText: string, endText: string): GapSegment[] {
  const start = clockMinute(startText);
  const end = clockMinute(endText);
  if (start === null || end === null || start === end) return [];
  return start < end
    ? [{ startMin: start, endMin: end }]
    : [{ startMin: start, endMin: 1440 }, { startMin: 0, endMin: end }];
}

function configuredDayEnd(restRules: RestRules, courses: readonly EffectiveDayCourse[]): number {
  const quietStart = clockMinute(restRules.quietStart);
  const quietEnd = clockMinute(restRules.quietEnd);
  const quietCutoff = quietStart !== null && quietEnd !== null && quietStart > quietEnd
    ? quietStart
    : DAY_END_MIN;
  const latestCourseEnd = courses.reduce((latest, course) => Math.max(latest, course.end_time ?? 0), DAY_START_MIN);
  return Math.min(1440, Math.max(quietCutoff, latestCourseEnd));
}

function overlap(a: GapSegment, b: GapSegment): boolean {
  return a.startMin < b.endMin && b.startMin < a.endMin;
}

function splitByOccupied(startMin: number, endMin: number, occupied: readonly GapSegment[]): GapSegment[] {
  let segments: GapSegment[] = startMin < endMin ? [{ startMin, endMin }] : [];
  const sorted = [...occupied].sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
  for (const block of sorted) {
    const next: GapSegment[] = [];
    for (const segment of segments) {
      if (!overlap(segment, block)) {
        next.push(segment);
        continue;
      }
      if (block.startMin > segment.startMin) next.push({ startMin: segment.startMin, endMin: block.startMin });
      if (block.endMin < segment.endMin) next.push({ startMin: block.endMin, endMin: segment.endMin });
    }
    segments = next;
  }
  return segments;
}

function resolveNodeId(campus: CampusProfileV2, place: string): string | null {
  const normalized = place.trim().toLocaleLowerCase();
  const node = campus.nodes.find((candidate) => candidate.id === place)
    ?? campus.nodes.find((candidate) => candidate.name.trim().toLocaleLowerCase() === normalized)
    ?? campus.nodes.find((candidate) => candidate.aliases.some((alias) => alias.trim().toLocaleLowerCase() === normalized));
  return node?.id ?? null;
}

function travelBetween(
  previous: EffectiveDayCourse | undefined,
  next: EffectiveDayCourse | undefined,
  campus: CampusProfileV2,
  mobility: MobilityProfile,
  dayEndMin: number,
): number {
  if (!previous || !next || previous.delivery === 'online' || next.delivery === 'online') return 0;
  const from = previous.place.trim();
  const to = next.place.trim();
  if (from.toLocaleLowerCase() === to.toLocaleLowerCase()) return 0;
  const fromId = resolveNodeId(campus, from);
  const toId = resolveNodeId(campus, to);
  if (!fromId || !toId) return 0;
  return computeShortestPathV2(campus, fromId, toId, mobility)?.minutes ?? dayEndMin - DAY_START_MIN;
}

export function computeDayGapsV2(
  courses: readonly CampusCourse[],
  date: string,
  overrides: readonly DayOverride[],
  campus: CampusProfileV2,
  mobility: MobilityProfile,
  options: DayGapOptions,
): DayGapSlot[] {
  const campusOverrides = overrides.filter((item) => !item.campusId || item.campusId === campus.id);
  const effective = applyDayOverridesToCourses(courses, date, campusOverrides)
    .filter((course) => Number.isFinite(course.time) && Number.isFinite(course.end_time) && (course.end_time ?? 0) > course.time)
    .sort((a, b) => a.time - b.time || (a.end_time ?? 0) - (b.end_time ?? 0));
  const restRules = normalizeRestRulesLunchV2(options.restRules);
  const dayEndMin = configuredDayEnd(restRules, effective);
  const lunchRangesForDay = lunchRanges(restRules.lunchStart, restRules.lunchEnd);
  const quietRangesForDay = quietRanges(restRules.quietStart, restRules.quietEnd);
  const gaps: DayGapSlot[] = [];
  const anchors: Array<{ previous?: EffectiveDayCourse; next?: EffectiveDayCourse; startMin: number; endMin: number }> = [];
  let cursor = DAY_START_MIN;
  let previous: EffectiveDayCourse | undefined;
  for (const course of effective) {
    const startMin = Math.max(DAY_START_MIN, course.time);
    if (startMin > cursor) anchors.push({ previous, next: course, startMin: cursor, endMin: startMin });
    cursor = Math.max(cursor, Math.min(dayEndMin, course.end_time as number));
    previous = course;
  }
  if (cursor < dayEndMin) anchors.push({ previous, startMin: cursor, endMin: dayEndMin });

  for (const anchor of anchors) {
    const pieces = splitByOccupied(anchor.startMin, anchor.endMin, [
      ...effective.map((course) => ({ startMin: course.time, endMin: course.end_time as number })),
      ...lunchRangesForDay,
      ...quietRangesForDay,
    ]);
    const travelMin = travelBetween(anchor.previous, anchor.next, campus, mobility, dayEndMin);
    const bufferMin = anchor.previous && anchor.next ? Math.max(0, Math.floor(options.bufferMin ?? 0)) : 0;
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index];
      const reservesTransition = index === pieces.length - 1 && Boolean(anchor.previous && anchor.next);
      const consumed = reservesTransition ? travelMin + bufferMin : 0;
      const usableEndMin = Math.max(piece.startMin, piece.endMin - consumed);
      const hitsLunch = lunchRangesForDay.some((range) => overlap(anchor, range));
      const hitsQuietHours = quietRangesForDay.some((range) => overlap(anchor, range));
      gaps.push({
        id: `gap-${date}-${piece.startMin}-${piece.endMin}`,
        date,
        startMin: piece.startMin,
        endMin: piece.endMin,
        fromPlace: anchor.previous?.place ?? '',
        toPlace: anchor.next?.place ?? '',
        travelMin: reservesTransition ? travelMin : 0,
        bufferMin: reservesTransition ? bufferMin : 0,
        usableStartMin: piece.startMin,
        usableEndMin,
        usableMin: Math.max(0, usableEndMin - piece.startMin),
        hitsLunch,
        hitsQuietHours,
      });
    }
  }
  const minimumGap = options.minGapThresholdMin ?? 25;
  return gaps.filter((gap) => gap.usableMin >= minimumGap && Number.isFinite(gap.usableMin));
}

/**
 * 若排程目标日期为今日，按本机当前分钟截断或跳过已过时的空窗，
 * 保留原始 gap.id（gap-YYYY-MM-DD-start-end）以便与 02 课表卡片精确对齐。
 */
export function trimGapsForCurrentTime(
  gaps: readonly DayGapSlot[],
  date: string,
  localToday: string,
  nowMin: number,
  minGapThresholdMin = 25,
): DayGapSlot[] {
  if (date !== localToday || !Number.isFinite(nowMin)) return [...gaps];
  const cutoff = Math.max(0, Math.ceil(nowMin));
  const result: DayGapSlot[] = [];
  for (const gap of gaps) {
    if (gap.usableEndMin <= cutoff) continue;
    const usableStartMin = Math.max(gap.usableStartMin, cutoff);
    const usableMin = Math.max(0, gap.usableEndMin - usableStartMin);
    if (usableMin < minGapThresholdMin) continue;
    result.push({
      ...gap,
      usableStartMin,
      usableMin,
    });
  }
  return result;
}

export function computeGapFreeSegments(
  gap: Pick<DayGapSlot, 'id' | 'date' | 'startMin' | 'endMin'> & Partial<Pick<DayGapSlot, 'usableStartMin' | 'usableEndMin'>>,
  blocksForDate: readonly ScheduledBlock[],
): GapSegment[] {
  const startMin = Math.max(gap.startMin, gap.usableStartMin ?? gap.startMin);
  const endMin = Math.min(gap.endMin, gap.usableEndMin ?? gap.endMin);
  const busy = blocksForDate
    .filter((block) => block.date === gap.date && block.gapId === gap.id && block.status !== 'bumped')
    .map((block) => ({ startMin: block.startMin, endMin: block.endMin }));
  return splitByOccupied(startMin, endMin, busy);
}

export function findMatchingGapV2(
  gaps: readonly DayGapSlot[],
  block: ScheduledBlock,
  sameDateBlocks: readonly ScheduledBlock[],
): DayGapSlot | undefined {
  const manual = block.source !== 'auto';
  return gaps.find((gap) => {
    const startMin = manual ? gap.startMin : gap.usableStartMin;
    const endMin = manual ? gap.endMin : gap.usableEndMin;
    if (block.startMin < startMin || block.endMin > endMin) return false;
    return !sameDateBlocks.some((other) => other.id !== block.id && other.date === block.date
      && other.status !== 'bumped' && block.startMin < other.endMin && block.endMin > other.startMin);
  });
}

function currentMinuteForDate(nowIso: string, date: string): number | null {
  const now = new Date(nowIso);
  if (Number.isNaN(now.getTime()) || now.toISOString().slice(0, 10) !== date) return null;
  return now.getUTCHours() * 60 + now.getUTCMinutes();
}

export function placeEventBlockInGap(
  event: UnifiedEvent,
  gap: DayGapSlot,
  existingBlocksForDate: readonly ScheduledBlock[],
  options: PlaceBlockOptions = {},
): PlaceBlockResult {
  const eventBlocks = existingBlocksForDate
    .filter((block) => block.date === gap.date && block.eventId === event.id && block.status !== 'bumped')
    .sort((a, b) => a.partIndex - b.partIndex || a.startMin - b.startMin);
  const remainingBefore = Math.max(0, Math.floor(event.durationMin - eventBlocks
    .reduce((sum, block) => sum + Math.max(0, block.endMin - block.startMin), 0)));
  if (remainingBefore === 0) return { placedBlocks: [], remainingMin: 0 };
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowMin = currentMinuteForDate(nowIso, gap.date);
  const preferredStartMin = Math.max(options.preferredStartMin ?? gap.startMin, nowMin ?? gap.startMin, gap.usableStartMin ?? gap.startMin);
  const free = computeGapFreeSegments(gap, existingBlocksForDate);
  const candidateSegments = free
    .map((segment) => ({ ...segment, startMin: Math.max(segment.startMin, preferredStartMin) }))
    .filter((segment) => segment.endMin > segment.startMin);
  const fullFit = candidateSegments.find((segment) => segment.endMin - segment.startMin >= remainingBefore);
  const segment = fullFit ?? (options.autoSplit ? candidateSegments.find((candidate) => candidate.endMin - candidate.startMin >= 15) : undefined);
  if (!segment) return { placedBlocks: [], remainingMin: remainingBefore };
  const startMin = segment.startMin;
  const availableMin = segment.endMin - startMin;
  const durationMin = Math.min(remainingBefore, availableMin);
  if (durationMin <= 0) return { placedBlocks: [], remainingMin: remainingBefore };
  if (durationMin < remainingBefore && durationMin < 15) return { placedBlocks: [], remainingMin: remainingBefore };
  const wasSplit = eventBlocks.some((block) => block.partTotal > 1);
  const partIndex = wasSplit ? Math.min(2, Math.max(...eventBlocks.map((block) => block.partIndex)) + 1) : 1;
  const partTotal = durationMin < remainingBefore || wasSplit ? 2 : 1;
  const block: ScheduledBlock = {
    id: `${event.id}-${gap.date}-${gap.id}-${startMin}`,
    eventId: event.id,
    date: gap.date,
    gapId: gap.id,
    startMin,
    endMin: startMin + durationMin,
    partIndex,
    partTotal,
    status: 'placed',
    updatedAt: nowIso,
  };
  return {
    placedBlocks: [block],
    remainingMin: remainingBefore - durationMin,
  };
}

export function removeScheduledBlock(blocks: readonly ScheduledBlock[], blockId: string): ScheduledBlock[] {
  return blocks.filter((block) => block.id !== blockId);
}

export function restoreBlocksAfterScheduleUndo(current: ScheduledBlock[], operation: ScheduleUndoEntry): ScheduledBlock[] {
  const beforeIds = new Set(operation.beforeBlocks.map((block) => block.id));
  const afterById = new Map(operation.afterBlocks.map((block) => [block.id, block]));
  const restored = current.filter((block) => {
    const added = afterById.get(block.id);
    return !added || beforeIds.has(block.id) || block.source !== 'auto'
      || block.eventId !== added.eventId || block.gapId !== added.gapId || block.startMin !== added.startMin
      || block.endMin !== added.endMin || block.status !== added.status;
  });
  const keptIds = new Set(restored.map((block) => block.id));
  for (const previous of operation.beforeBlocks) {
    if (afterById.has(previous.id) || keptIds.has(previous.id)) continue;
    const overlaps = restored.some((block) => block.date === previous.date
      && (!previous.campusId || !block.campusId || previous.campusId === block.campusId)
      && block.status !== 'bumped' && block.startMin < previous.endMin && previous.startMin < block.endMin);
    if (!overlaps) {
      restored.push(previous);
      keptIds.add(previous.id);
    }
  }
  return restored.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin || a.id.localeCompare(b.id));
}

export function insertEmergencyAndBumpBlocks(
  date: string,
  startMin: number,
  endMin: number,
  existingBlocks: readonly ScheduledBlock[],
  campusId?: string,
): { blocks: ScheduledBlock[]; bumpedIds: string[] } {
  const bumpedIds: string[] = [];
  const blocks = existingBlocks.map((block) => {
    const overlaps = block.date === date && block.status === 'placed'
      && (campusId === undefined || block.campusId === campusId)
      && block.startMin < endMin && startMin < block.endMin;
    if (!overlaps) return block;
    bumpedIds.push(block.id);
    return { ...block, status: 'bumped' as const };
  });
  return { blocks, bumpedIds };
}
