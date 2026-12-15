import type { ActiveTripExecution, AppPrefsV2, CampusProfileV2, DayOverride, MobilityProfile, RestRules, ScheduledBlock, UnifiedEvent } from './contracts.ts';
import { effectivePeriodPairs } from './custom-campus.ts';
import type { ScheduleCourse } from './schedule-intelligence.ts';
import { applyDayOverridesToCourses, normalizeRestRulesLunchV2 } from './slots-v2.ts';

export type LiveSchedulePhase = 'focus' | 'trip' | 'class' | 'upcoming' | 'task' | 'lunch' | 'window' | 'quiet';

export type LiveScheduleAction = {
  action: string;
  label: string;
  targetPage?: 'trip' | 'slots';
  eventId?: string;
};

export type LiveFocusSession = {
  eventId: string;
  title: string;
  status: 'running' | 'paused';
  startedAtMs: number;
  elapsedMs: number;
  plannedMin: number;
  extraMin?: number;
};

export type LiveScheduleSegment = {
  startMs: number;
  endMs: number;
  phase: LiveSchedulePhase;
  title: string;
  subtitle: string;
  shortChipPrefix: string;
  shortChipSuffix?: string;
  targetPage?: 'trip' | 'slots';
  eventId?: string;
  actions: LiveScheduleAction[];
  countdownTargetMs: number | null;
  startedAtMs?: number;
};

export type LiveScheduleSnapshot = {
  todayTimelineVersion?: 1;
  todayTimeline?: LiveScheduleSegment[];
  sampledAtMs?: number;
  active: boolean;
  phase: LiveSchedulePhase;
  title: string;
  subtitle: string;
  shortChip: string;
  countdownTargetMs: number | null;
  progressPct: number;
  actions: LiveScheduleAction[];
  eventId?: string;
  targetPage?: 'trip' | 'slots';
  startedAtMs?: number;
  elapsedMs?: number;
  plannedMin?: number;
  extraMin?: number;
  status?: 'running' | 'paused';
  windowStartedAtMs?: number;
};

export type LiveScheduleInput = {
  now: Date | number;
  courses: readonly ScheduleCourse[];
  overrides: readonly DayOverride[];
  scheduledBlocks: readonly ScheduledBlock[];
  events: readonly UnifiedEvent[];
  campus: CampusProfileV2;
  periodPrefs?: Pick<AppPrefsV2, 'season' | 'periodShiftMin'>;
  mobility: MobilityProfile;
  restRules: RestRules;
  focusSession: LiveFocusSession | null;
  activeTrip: ActiveTripExecution | null;
};

type Activity = {
  kind: 'course' | 'block';
  id: string;
  eventId?: string;
  title: string;
  place: string;
  room: string;
  startMin: number;
  endMin: number;
  startMs: number;
  endMs: number;
};

function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function dateAtMinute(date: Date, minute: number): number {
  const value = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  value.setMinutes(minute);
  return value.getTime();
}

function formatTime(minute: number): string {
  const safeMinute = Math.max(0, Math.min(1439, Math.trunc(minute)));
  return `${String(Math.floor(safeMinute / 60)).padStart(2, '0')}:${String(safeMinute % 60).padStart(2, '0')}`;
}

function parseClock(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour <= 23 && minute <= 59 ? hour * 60 + minute : null;
}

function percent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function quietSnapshot(): LiveScheduleSnapshot {
  return {
    active: false,
    phase: 'quiet',
    title: '夜间静默',
    subtitle: '',
    shortChip: '',
    countdownTargetMs: null,
    progressPct: 0,
    actions: [],
  };
}

function isQuietTime(now: Date, rules: RestRules): boolean {
  const start = parseClock(rules.quietStart);
  const end = parseClock(rules.quietEnd);
  if (start === null || end === null || start === end) return false;
  const minute = now.getHours() * 60 + now.getMinutes();
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

function activitiesForDate(input: LiveScheduleInput, date: Date, periods: readonly [number, number][]): Activity[] {
  const isoDate = localDateKey(date);
  const activities: Activity[] = [];
  const courses = applyDayOverridesToCourses(input.courses, isoDate, input.overrides);

  for (const course of courses) {
    const first = course.start_period ?? 0;
    const last = course.end_period ?? first;
    const startPeriod = periods[first - 1];
    const endPeriod = last >= first ? periods[last - 1] : undefined;
    const startMin = startPeriod && endPeriod ? startPeriod[0] : course.time;
    const endMin = startPeriod && endPeriod ? endPeriod[1] : course.end_time ?? course.end_period ?? startMin + 45;
    if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) continue;
    activities.push({
      kind: 'course',
      id: String(course.id ?? `${course.title ?? 'course'}-${startMin}`),
      title: course.title?.trim() || '课程',
      place: course.place?.trim() || '',
      room: course.room?.trim() || '',
      startMin,
      endMin,
      startMs: dateAtMinute(date, startMin),
      endMs: dateAtMinute(date, endMin),
    });
  }

  const eventsById = new Map(input.events.map((event) => [event.id, event]));
  for (const block of input.scheduledBlocks) {
    if (block.date !== isoDate || block.status !== 'placed') continue;
    if (block.campusId && block.campusId !== input.campus.id) continue;
    const event = eventsById.get(block.eventId);
    if (!event || event.completed || block.endMin <= block.startMin) continue;
    activities.push({
      kind: 'block',
      id: block.id,
      eventId: event.id,
      title: event.title,
      place: event.placeName,
      room: '',
      startMin: block.startMin,
      endMin: block.endMin,
      startMs: dateAtMinute(date, block.startMin),
      endMs: dateAtMinute(date, block.endMin),
    });
  }

  return activities.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
}

function activitiesForWeek(input: LiveScheduleInput, now: Date): Activity[] {
  const result: Activity[] = [];
  const periods = input.periodPrefs
    ? effectivePeriodPairs(input.campus.periodSchedule, input.periodPrefs.season, input.periodPrefs.periodShiftMin)
    : [];
  for (let offset = -1; offset <= 7; offset += 1) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    result.push(...activitiesForDate(input, date, periods));
  }
  return result.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
}

function placeLabel(activity: Activity): string {
  const place = activity.place.trim();
  let room = activity.room.trim();
  if (place && place.endsWith('\u697c')) {
    if (room.toLocaleLowerCase().startsWith(place.toLocaleLowerCase())) {
      const suffix = room.slice(place.length).trim().replace(/^(?:\u6559\u5b66)?\u697c(?:[\s\-\u2014\u2013\u00b7/:\uFF1A]+|(?=\d))/, '').trim();
      return suffix ? `${place} ${suffix}` : place;
    }
    room = room.replace(/^(?:\u6559\u5b66)?\u697c(?:[\s\-\u2014\u2013\u00b7/:\uFF1A]+|(?=\d))/, '').trim();
  }
  if (!place || room.toLocaleLowerCase().startsWith(place.toLocaleLowerCase())) return room || place;
  return [place, room].filter(Boolean).join(' ');
}

function focusSnapshot(focus: LiveFocusSession, nowMs: number): LiveScheduleSnapshot {
  const plannedMin = Math.max(1, Math.trunc(focus.plannedMin || 1));
  const extraMin = Math.max(0, Math.trunc(focus.extraMin || 0));
  const budgetMs = (plannedMin + extraMin) * 60_000;
  const elapsedMs = Math.max(0, focus.elapsedMs)
    + (focus.status === 'running' ? Math.max(0, nowMs - focus.startedAtMs) : 0);
  const overtimeMin = Math.ceil(Math.max(0, elapsedMs - budgetMs) / 60_000);
  const paused = focus.status === 'paused';

  return {
    active: true,
    phase: 'focus',
    title: `${paused ? '专注已暂停' : '专注中'} · ${focus.title || '待办执行'}`,
    subtitle: `计划 ${plannedMin + extraMin} 分`,
    shortChip: paused ? '已暂停' : overtimeMin ? `超时+${overtimeMin}m` : `专注${Math.floor(elapsedMs / 60_000)}m`,
    countdownTargetMs: !paused && elapsedMs < budgetMs ? nowMs + budgetMs - elapsedMs : null,
    progressPct: percent((elapsedMs / budgetMs) * 100),
    actions: [
      { action: 'focus-toggle-pause', label: paused ? '继续' : '暂停', targetPage: 'trip', eventId: focus.eventId },
      { action: 'focus-open-complete', label: '去结算', targetPage: 'trip', eventId: focus.eventId },
    ],
    eventId: focus.eventId,
    targetPage: 'trip',
    startedAtMs: focus.startedAtMs,
    elapsedMs,
    plannedMin,
    extraMin,
    status: focus.status,
  };
}

function tripSnapshot(trip: ActiveTripExecution, nowMs: number): LiveScheduleSnapshot {
  const stop = trip.stops[trip.currentStopIndex];
  const handling = trip.phase === 'handle';
  const phaseStartedAt = handling ? stop?.actualArriveIso || trip.legStartedAtIso : trip.legStartedAtIso;
  const parsedStart = Date.parse(phaseStartedAt);
  const startedAtMs = Number.isFinite(parsedStart) ? parsedStart : nowMs;
  const expectedMin = Math.max(1, handling
    ? (stop?.estHandleMin ?? 1) + (stop?.queueDeltaMin ?? 0)
    : stop?.estMoveMin ?? 1);
  const targetMs = startedAtMs + expectedMin * 60_000;
  const remainingMin = Math.ceil((targetMs - nowMs) / 60_000);
  const label = stop?.label?.trim() || stop?.placeName?.trim() || '当前站点';
  const place = stop?.placeName?.trim() || '';

  return {
    active: true,
    phase: 'trip',
    title: handling ? `办理中 · ${label}` : `前往${label}`,
    subtitle: [place, handling ? '到站办理' : '顺路行程'].filter(Boolean).join(' · '),
    shortChip: remainingMin < 0 ? `超时+${Math.abs(remainingMin)}m` : `途经${remainingMin}m`,
    countdownTargetMs: remainingMin > 0 ? targetMs : null,
    progressPct: percent(((nowMs - startedAtMs) / (expectedMin * 60_000)) * 100),
    actions: [{ action: 'open-trip', label: '查看路线', targetPage: 'trip' }],
    targetPage: 'trip',
    startedAtMs,
    elapsedMs: Math.max(0, nowMs - startedAtMs),
    plannedMin: expectedMin,
    status: 'running',
  };
}

function classSnapshot(activity: Activity, nowMs: number): LiveScheduleSnapshot {
  const durationMs = Math.max(1, activity.endMs - activity.startMs);
  const remainingMin = Math.ceil((activity.endMs - nowMs) / 60_000);
  const place = placeLabel(activity);
  return {
    active: true,
    phase: 'class',
    title: `上课中 · ${activity.title}`,
    subtitle: `${place ? `${place} · ` : ''}${formatTime(activity.startMin)}-${formatTime(activity.endMin)}`,
    shortChip: `上课${remainingMin}m`,
    countdownTargetMs: activity.endMs,
    progressPct: percent(((nowMs - activity.startMs) / durationMs) * 100),
    actions: [{ action: 'open-slots', label: '查看课表', targetPage: 'slots' }],
    targetPage: 'slots',
    startedAtMs: activity.startMs,
    elapsedMs: nowMs - activity.startMs,
    plannedMin: Math.max(1, Math.round(durationMs / 60_000)),
  };
}

function upcomingSnapshot(activity: Activity, nowMs: number): LiveScheduleSnapshot {
  const untilStartMin = Math.max(0, Math.ceil((activity.startMs - nowMs) / 60_000));
  const place = placeLabel(activity);
  const typeLabel = activity.kind === 'course' ? '上课' : '待办';
  return {
    active: true,
    phase: 'upcoming',
    title: `即将开始 · ${formatTime(activity.startMin)} ${activity.title}`,
    subtitle: `${place ? `${place} · ` : ''}${activity.kind === 'course' ? '建议出发前往' : '已排入日程'}`,
    shortChip: `${untilStartMin}分后${typeLabel}`,
    countdownTargetMs: activity.startMs,
    progressPct: 0,
    actions: [{ action: 'open-slots', label: '查看日程', targetPage: 'slots', eventId: activity.eventId }],
    eventId: activity.eventId,
    targetPage: 'slots',
    startedAtMs: nowMs,
    elapsedMs: 0,
    plannedMin: Math.max(1, Math.round((activity.endMs - activity.startMs) / 60_000)),
  };
}

function windowSnapshot(activities: readonly Activity[], date: Date, nowMs: number, rules: RestRules): LiveScheduleSnapshot {
  const normalizedRules = normalizeRestRulesLunchV2(rules);
  const quietEnd = parseClock(normalizedRules.quietEnd) ?? 8 * 60;
  const quietStart = parseClock(normalizedRules.quietStart) ?? 23 * 60;
  const lunchStartMin = parseClock(normalizedRules.lunchStart);
  const lunchEndMin = parseClock(normalizedRules.lunchEnd);
  const hasLunch = lunchStartMin !== null && lunchEndMin !== null
    && lunchEndMin > lunchStartMin && lunchEndMin - lunchStartMin <= 5 * 60;
  const lunchStartMs = hasLunch && lunchStartMin !== null ? dateAtMinute(date, lunchStartMin) : null;
  const lunchEndMs = hasLunch && lunchEndMin !== null ? dateAtMinute(date, lunchEndMin) : null;
  const resolvedLunchEndMin = lunchEndMin ?? 0;
  const minute = date.getHours() * 60 + date.getMinutes();
  const beforeQuiet = quietStart < quietEnd && minute < quietStart;
  const dayStartMs = dateAtMinute(date, beforeQuiet ? 0 : quietEnd);
  const quietBoundaryMs = dateAtMinute(date, quietStart === quietEnd ? 1440
    : quietStart < quietEnd ? (beforeQuiet ? quietStart : quietStart + 1440) : quietStart);
  const next = activities.find((activity) => nowMs < activity.startMs && activity.startMs <= quietBoundaryMs);
  const place = next ? placeLabel(next) : '';

  if (lunchStartMs !== null && lunchEndMs !== null && lunchStartMs <= nowMs && nowMs < lunchEndMs) {
    const remainLunchMin = Math.max(0, Math.ceil((lunchEndMs - nowMs) / 60_000));
    const afterLunchActivity = activities.find((activity) => activity.startMs >= lunchEndMs && activity.startMs < dateAtMinute(date, 1440));
    const afterLunchGapMin = afterLunchActivity ? Math.floor((afterLunchActivity.startMs - lunchEndMs) / 60_000) : 0;
    return {
      active: true,
      phase: 'lunch',
      title: `\u5348\u4f11\u4e2d \u00b7 \u8fd8\u5269 ${remainLunchMin} \u5206`,
      subtitle: afterLunchActivity
        ? afterLunchGapMin > 0
          ? `${formatTime(resolvedLunchEndMin)}\u2013${formatTime(afterLunchActivity.startMin)} \u7a7a\u7a97 \u00b7 \u4e0b\u9879 ${formatTime(afterLunchActivity.startMin)} ${afterLunchActivity.title}`
          : `\u4e0b\u9879 ${formatTime(afterLunchActivity.startMin)} \u00b7 ${afterLunchActivity.title}`
        : `\u5348\u4f11\u81f3 ${formatTime(resolvedLunchEndMin)} \u00b7 \u4e0b\u5348\u6682\u65e0\u8bfe\u7a0b`,
      shortChip: `\u5348\u4f11${remainLunchMin}m`,
      countdownTargetMs: lunchEndMs,
      progressPct: percent(((nowMs - lunchStartMs) / Math.max(1, lunchEndMs - lunchStartMs)) * 100),
      actions: [{ action: 'open-slots', label: '\u67e5\u770b\u65e5\u7a0b', targetPage: 'slots' }],
      targetPage: 'slots',
      startedAtMs: lunchStartMs,
      elapsedMs: Math.max(0, nowMs - lunchStartMs),
      windowStartedAtMs: lunchStartMs,
    };
  }

  const previousEnd = Math.max(dayStartMs, ...activities.filter((activity) => activity.endMs <= nowMs).map((activity) => activity.endMs));
  const startBoundaries = [dayStartMs];
  startBoundaries.push(previousEnd);
  if (lunchEndMs !== null && lunchEndMs <= nowMs) startBoundaries.push(lunchEndMs);
  const endBoundaries = [quietBoundaryMs];
  if (next) endBoundaries.push(next.startMs);
  if (lunchStartMs !== null && nowMs < lunchStartMs) endBoundaries.push(lunchStartMs);
  const winStartMs = Math.max(...startBoundaries);
  const winEndMs = Math.min(...endBoundaries);
  const remainingMin = Math.max(0, Math.ceil((winEndMs - nowMs) / 60_000));
  const freeDuration = Math.max(1, winEndMs - winStartMs);

  return {
    active: true,
    phase: 'window',
    title: `\u5f53\u524d\u7a7a\u7a97\u5269 ${remainingMin} \u5206`,
    subtitle: next
      ? `\u4e0b\u9879 ${formatTime(next.startMin)} \u00b7 ${next.title}${place ? `\uff08${place}\uff09` : ''}`
      : `\u7a7a\u7a97\u81f3 ${formatTime(new Date(winEndMs).getHours() * 60 + new Date(winEndMs).getMinutes())} \u00b7 \u6682\u65e0\u540e\u7eed\u8bfe\u7a0b\u6216\u5f85\u529e`,
    shortChip: `\u7a7a\u7a97${remainingMin}m`,
    countdownTargetMs: winEndMs,
    progressPct: percent(((nowMs - winStartMs) / freeDuration) * 100),
    actions: [{ action: 'open-slots', label: '\u67e5\u770b\u65e5\u7a0b', targetPage: 'slots' }],
    targetPage: 'slots',
    startedAtMs: winStartMs,
    elapsedMs: Math.max(0, nowMs - winStartMs),
    windowStartedAtMs: winStartMs,
  };
}

function scheduledSnapshot(activities: readonly Activity[], now: Date, nowMs: number, restRules: RestRules): LiveScheduleSnapshot {
  const currentCourse = activities.find((activity) => activity.kind === 'course'
    && activity.startMs <= nowMs && nowMs < activity.endMs);
  if (currentCourse) return classSnapshot(currentCourse, nowMs);
  const currentBlock = activities.find((activity) => activity.kind === 'block'
    && activity.startMs <= nowMs && nowMs < activity.endMs);
  if (currentBlock) {
    const base = classSnapshot(currentBlock, nowMs);
    return {
      ...base, phase: 'task', title: '待办中 · ' + currentBlock.title,
      shortChip: base.shortChip.replace('上课', '待办'), eventId: currentBlock.eventId,
      actions: [{ action: 'open-slots', label: '查看待办', targetPage: 'slots', eventId: currentBlock.eventId }],
    };
  }

  if (isQuietTime(now, restRules)) return quietSnapshot();
  const nextActivity = activities.find((activity) => activity.startMs >= nowMs);
  const normalizedRules = normalizeRestRulesLunchV2(restRules);
  const lunchStartMin = parseClock(normalizedRules.lunchStart);
  const lunchEndMin = parseClock(normalizedRules.lunchEnd);
  const inLunch = lunchStartMin !== null && lunchEndMin !== null && lunchEndMin > lunchStartMin
    && lunchEndMin - lunchStartMin <= 5 * 60
    && dateAtMinute(now, lunchStartMin) <= nowMs && nowMs < dateAtMinute(now, lunchEndMin);
  if (inLunch) {
    return windowSnapshot(activities, now, nowMs, restRules);
  }
  if (nextActivity && nextActivity.startMs - nowMs <= 30 * 60_000) {
    return upcomingSnapshot(nextActivity, nowMs);
  }
  return windowSnapshot(activities, now, nowMs, restRules);
}

function timelineForToday(activities: readonly Activity[], now: Date, rules: RestRules): LiveScheduleSegment[] {
  const midnight = dateAtMinute(now, 0);
  const tomorrow = dateAtMinute(now, 1440);
  const today = activities.filter((activity) => activity.startMs < tomorrow && activity.endMs > midnight);
  const clockBoundaries = [rules.lunchStart, rules.lunchEnd, rules.quietStart, rules.quietEnd]
    .map(parseClock).filter((minute): minute is number => minute !== null).map((minute) => dateAtMinute(now, minute));
  const boundaries = [...new Set([midnight, tomorrow, ...clockBoundaries,
    ...today.flatMap(({ startMs, endMs }) => [startMs - 30 * 60_000, startMs, endMs])])]
    .filter((value) => midnight <= value && value <= tomorrow).sort((a, b) => a - b);
  const timeline: LiveScheduleSegment[] = [];
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    const startMs = boundaries[index];
    const endMs = boundaries[index + 1];
    const snapshot = scheduledSnapshot(activities, new Date(startMs), startMs, rules);
    const { phase, subtitle, targetPage, eventId, actions, countdownTargetMs } = snapshot;
    const title = phase === 'lunch' ? '午休中 · 还剩 {minutes} 分'
      : phase === 'window' ? '当前空窗剩 {minutes} 分' : snapshot.title;
    const upcomingSuffix = phase === 'upcoming' ? snapshot.shortChip.replace(/^\d+/, '') : undefined;
    const shortChipPrefix = phase === 'upcoming' ? '' : snapshot.shortChip.replace(/\d+m$/, '');
    const startedAtMs = phase === 'upcoming' ? undefined : snapshot.startedAtMs;
    const fields = { phase, title, subtitle, shortChipPrefix, shortChipSuffix: upcomingSuffix,
      targetPage, eventId, actions, countdownTargetMs, startedAtMs };
    const previous = timeline.at(-1);
    if (previous && previous.phase === phase && previous.title === title && previous.subtitle === subtitle
      && previous.countdownTargetMs === countdownTargetMs && previous.eventId === eventId
      && previous.startedAtMs === startedAtMs) {
      previous.endMs = endMs;
    } else timeline.push({ startMs, endMs, ...fields });
  }
  return timeline.filter((segment) => segment.endMs > now.getTime());
}

export function computeLiveScheduleSnapshot(input: LiveScheduleInput): LiveScheduleSnapshot {
  const now = input.now instanceof Date ? new Date(input.now) : new Date(input.now);
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return quietSnapshot();
  const restRules = normalizeRestRulesLunchV2(input.restRules);
  const activities = activitiesForWeek(input, now);
  const snapshot = (() => {
    if (input.focusSession && ['running', 'paused'].includes(input.focusSession.status)) {
      return focusSnapshot(input.focusSession, nowMs);
    }
    if (input.activeTrip && ['travel', 'handle'].includes(input.activeTrip.phase)) {
      return tripSnapshot(input.activeTrip, nowMs);
    }
    return scheduledSnapshot(activities, now, nowMs, restRules);
  })();
  return { ...snapshot, sampledAtMs: nowMs, todayTimelineVersion: 1, todayTimeline: timelineForToday(activities, now, restRules) };
}
