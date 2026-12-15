import type { CampusCourse } from './campus-presets';
import type { MobilityMode } from './mobility-and-inbox';

export type ScheduleCourse = CampusCourse & { end_time: number; delivery: 'online' | 'offline'; title: string };
export type ScheduleParseResult = { courses: ScheduleCourse[]; conflicts: ScheduleCourse[][]; unmapped: string[] };
export type ScheduleOptions = { catalog?: CampusCourse[]; templateId?: string; termStart: string; periods?: [number, number][]; allowUnmapped?: boolean };
export type LlmScheduleCourseInput = {
  title?: unknown;
  teacher?: unknown;
  weekdays?: unknown;
  weeksText?: unknown;
  startPeriod?: unknown;
  endPeriod?: unknown;
  startTime?: unknown;
  endTime?: unknown;
  timeSource?: unknown;
  building?: unknown;
  room?: unknown;
  delivery?: unknown;
};

const jluTimes: [number, number][] = [[480, 530], [530, 580], [600, 650], [650, 700], [810, 860], [860, 910], [930, 980], [980, 1030], [1110, 1160], [1160, 1210], [1210, 1265]];
const thuTimes: [number, number][] = [[480, 575], [585, 680], [810, 905], [915, 1010], [1080, 1175], [1185, 1280]];
const generalTimes: [number, number][] = [
  [480, 525], [530, 575], [600, 645], [650, 695], [810, 855], [860, 905],
  [930, 975], [980, 1025], [1080, 1125], [1130, 1175], [1200, 1245], [1250, 1295],
];
const roomAliases: [RegExp, string][] = [
  [/李四光实验楼|李四光实验室/, '李四光实验楼'], [/李四光楼/, '李四光楼'],
  [/第三教学楼|三教/, '第三教学楼'], [/敬信教学楼|敬信楼/, '敬信教学楼'],
  [/经信教学楼|经信楼/, '经信教学楼'], [/逸夫教学楼|逸夫楼/, '逸夫教学楼'],
  [/体育场/, '体育场'], [/南苑菜鸟驿站|菜鸟驿站|菜鸟/, '南苑菜鸟驿站'],
  [/地质学基础实验室\s*139|地质学基础实验室139/, '李四光实验楼'],
  [/403实验室|403\s*实验室/, '李四光实验楼'], [/鼎新图书馆|鼎新/, '鼎新图书馆'],
  [/莘子园食堂|莘子园/, '莘子园食堂'], [/湖畔餐厅|湖畔/, '湖畔餐厅'], [/经信文印店/, '经信文印店'],
  [/第六教学楼|六教/, '第六教学楼'], [/C楼文印中心|C楼文印/, 'C楼文印中心'],
  [/李文正馆/, '李文正馆'], [/紫荆园食堂|紫荆园/, '紫荆园食堂'],
  [/桃李园食堂|桃李园/, '桃李园食堂'], [/紫荆近邻宝驿站|近邻宝/, '紫荆近邻宝驿站'],
];

export function normalizeIsoDate(value: string, fallback = '2026-09-07'): string {
  const cleaned = String(value ?? '').trim();
  let year: number;
  let month: number;
  let day: number;
  const sepMatch = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(cleaned);
  const compactMatch = /^(\d{4})(\d{2})(\d{2})$/.exec(cleaned);
  if (sepMatch) {
    year = Number(sepMatch[1]);
    month = Number(sepMatch[2]);
    day = Number(sepMatch[3]);
  } else if (compactMatch) {
    year = Number(compactMatch[1]);
    month = Number(compactMatch[2]);
    day = Number(compactMatch[3]);
  } else {
    return fallback;
  }
  if (!Number.isInteger(year) || year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return fallback;
  }
  const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const probe = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(probe.getTime()) || probe.toISOString().slice(0, 10) !== iso) {
    return fallback;
  }
  return iso;
}

function dateAdd(date: string, days: number): string {
  const safeIso = normalizeIsoDate(date);
  const safeDays = Number.isFinite(days) ? Math.max(-36500, Math.min(36500, Math.trunc(days))) : 0;
  const result = new Date(`${safeIso}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + safeDays);
  if (Number.isNaN(result.getTime())) return safeIso;
  return result.toISOString().slice(0, 10);
}
function dateWeekday(date: string): number {
  const safeIso = normalizeIsoDate(date);
  return (new Date(`${safeIso}T00:00:00Z`).getUTCDay() + 6) % 7 + 1;
}
export function weekDate(termStart: string, week: number, weekday: number): string {
  const safeWeek = Number.isFinite(week) ? Math.max(1, Math.min(30, Math.trunc(week))) : 1;
  const safeWeekday = Number.isFinite(weekday) ? Math.max(1, Math.min(7, Math.trunc(weekday))) : 1;
  return dateAdd(termStart, (safeWeek - 1) * 7 + safeWeekday - 1);
}
function parseTime(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}
export function extractRoomSuffix(rawPlace: string, buildingName: string, aliases: readonly string[] = []): string {
  const trimmed = String(rawPlace ?? '').trim();
  if (!trimmed) return '';
  const expanded = new Set<string>();
  for (const item of [buildingName, ...aliases]) {
    const clean = String(item ?? '').trim();
    if (!clean) continue;
    expanded.add(clean);
    if (clean.endsWith('教学楼') && clean.length > 3) {
      expanded.add(`${clean.slice(0, -3)}楼`);
    }
  }
  const candidates = [...expanded].sort((a, b) => b.length - a.length);
  const lower = trimmed.toLocaleLowerCase();
  for (const candidate of candidates) {
    const idx = lower.indexOf(candidate.toLocaleLowerCase());
    if (idx < 0) continue;
    let after = trimmed.slice(idx + candidate.length).trim();
    if (!candidate.endsWith('楼') && /^教学楼|^楼/.test(after)) {
      after = after.replace(/^(?:教学楼|楼)/, '');
    }
    after = after.replace(/^[\s\-–—/:：·,，]+/, '').trim();
    if (after) return after;
    return '';
  }
  return '';
}

export function splitUnmappedPlace(rawPlace: string): { building: string; room: string } {
  const original = String(rawPlace ?? '').trim();
  if (!original) return { building: '', room: '' };
  const withoutCampus = original.replace(
    /^(?:前卫南区|前卫北区|前卫|南岭|朝阳|和平|新民|南湖|中心校区|中心|主校区|新校区|东校区|西校区|南校区|北校区)\s*[-—–/:：·]\s*/,
    '',
  ).trim();
  const base = withoutCampus || original;
  const dashParts = base.split(/\s*[-—–]\s*/).map((part) => part.trim()).filter(Boolean);
  if (dashParts.length >= 2) {
    return {
      building: dashParts[0],
      room: dashParts.slice(1).join('-'),
    };
  }
  const trailingRoom = /^(.+?(?:教学楼|实验楼|实验室|教研楼|综合楼|主楼|体育馆|体育场|图书馆|大楼|大厦|楼|馆))\s*([A-Za-z]?\d+[A-Za-z0-9\-]*(?:[（(][^）)]*[）)])?|第?[一二三四五六七八九十\d]+阶梯?|[东南西北][区侧]?\d*.*)$/.exec(base);
  if (trailingRoom) {
    return {
      building: trailingRoom[1].trim(),
      room: trailingRoom[2].replace(/^[\s\-–—/:：·]+/, '').trim(),
    };
  }
  return { building: base, room: '' };
}

function canonicalRoom(value: string, catalog: CampusCourse[] = []): string | null {
  const compact = value.replace(/\s+/g, '');
  return roomAliases.find(([pattern]) => pattern.test(compact))?.[1]
    ?? catalog.find((course) => compact.includes(course.place.replace(/\s+/g, '')))?.place ?? null;
}
function deliveryFrom(value: string): 'online' | 'offline' { return /线上|网课|在线|腾讯会议|钉钉/.test(value) ? 'online' : 'offline'; }
function periods(templateId: string): [number, number][] {
  return templateId === 'jlu_standard' ? jluTimes : ['thu_six', 'thu_standard'].includes(templateId) ? thuTimes : generalTimes;
}
export function parseWeeks(value: string): number[] {
  const raw = String(value ?? '')
    // 剔除嵌套在周次文本中的节次片段（如 "[1-2节]"、"(第3-4节)"），防止把节次号误解析为周次
    .replace(/[\[【(（]\s*第?\s*\d+(?:\s*[-–~至到,，]\s*\d+)*\s*节\s*[\]】)）]/g, ' ')
    .replace(/第\s*\d+(?:\s*[-–~至到]\s*\d+)?\s*节/g, ' ')
    .trim();
  if (!raw) return [];
  const oddRegex = /单周|單周|[(\[（【]\s*单\s*[)\]）】]|(?<![A-Za-z])单(?![A-Za-z])|\bodd\b/i;
  const evenRegex = /双周|雙周|[(\[（【]\s*双\s*[)\]）】]|(?<![A-Za-z])双(?![A-Za-z])|\beven\b/i;
  const segments = raw.split(/[,，、;；|]+/).map((segment) => segment.trim()).filter(Boolean);
  // 若仅最后一段带有 "周(单)"/"单周" 等尾缀且前面段未单独写"周"（如 "1-8,10-14周(单)"），则该单双周规则覆盖前面共享段
  const lastSeg = segments.at(-1) ?? '';
  const sharedTailOdd = segments.length > 1 && oddRegex.test(lastSeg) && !evenRegex.test(lastSeg)
    && segments.slice(0, -1).every((seg) => !/周|单|單|双|雙|odd|even/i.test(seg));
  const sharedTailEven = segments.length > 1 && evenRegex.test(lastSeg) && !oddRegex.test(lastSeg)
    && segments.slice(0, -1).every((seg) => !/周|单|單|双|雙|odd|even/i.test(seg));
  const numbers: number[] = [];
  for (const cleanSeg of segments) {
    const segOdd = oddRegex.test(cleanSeg);
    const segEven = evenRegex.test(cleanSeg);
    const parity = segOdd && !segEven ? 'odd'
      : segEven && !segOdd ? 'even'
        : sharedTailOdd ? 'odd'
          : sharedTailEven ? 'even'
            : 'all';
    for (const part of cleanSeg.match(/\d+(?:\s*[-–~至到]\s*\d+)?/g) ?? []) {
      const [first, last = first] = part.split(/[-–~至到]/).map(Number);
      if (Number.isInteger(first) && Number.isInteger(last) && first >= 1 && last <= 30 && last >= first && last - first < 32) {
        for (let week = first; week <= last; week += 1) {
          if (parity === 'odd' && week % 2 === 0) continue;
          if (parity === 'even' && week % 2 === 1) continue;
          numbers.push(week);
        }
      }
    }
  }
  return [...new Set(numbers)].sort((a, b) => a - b);
}
function continuousGroups(weeks: number[]): number[][] {
  const groups: number[][] = [];
  for (const week of weeks) {
    const current = groups.at(-1);
    if (!current || week !== current.at(-1)! + 1) groups.push([week]);
    else current.push(week);
  }
  return groups;
}
function csvRows(content: string): string[][] {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  const rows: string[][] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (const line of lines) {
    for (let index = 0; index < line.length; index += 1) {
      const character = line[index];
      if (character === '"' && line[index + 1] === '"' && quoted) { cell += '"'; index += 1; }
      else if (character === '"') quoted = !quoted;
      else if (character === ',' && !quoted) { cells.push(cell.trim()); cell = ''; }
      else cell += character;
    }
    if (quoted) {
      cell += '\n';
      continue;
    }
    cells.push(cell.trim());
    if (cells.some(Boolean)) rows.push(cells);
    cells = [];
    cell = '';
  }
  if (cells.length || cell) {
    cells.push(cell.trim());
    if (cells.some(Boolean)) rows.push(cells);
  }
  return rows;
}
function csvValue(row: string[], headers: string[], names: string[]): string {
  const index = headers.findIndex((header) => names.some((name) => header.includes(name)));
  return index < 0 ? '' : row[index] ?? '';
}
export function detectScheduleConflicts(courses: ScheduleCourse[]): ScheduleCourse[][] {
  const conflicts: ScheduleCourse[][] = [];
  for (let left = 0; left < courses.length; left += 1) {
    for (let right = left + 1; right < courses.length; right += 1) {
      const first = courses[left]; const second = courses[right];
      if (first.delivery === 'online' || second.delivery === 'online') continue;
      if (first.weekdays.some((day) => second.weekdays.includes(day))
          && first.valid_from <= second.valid_to && second.valid_from <= first.valid_to
          && first.time < second.end_time && second.time < first.end_time) conflicts.push([first, second]);
    }
  }
  return conflicts;
}

function parsePositiveInt(value: unknown): number | null {
  const numeric = typeof value === 'number' ? value : Number(String(value ?? '').match(/\d+/)?.[0] ?? NaN);
  return Number.isInteger(numeric) && numeric >= 1 && numeric <= 30 ? numeric : null;
}

export type DetectedPeriod = { period: number; startTime: string; endTime: string };
type PeriodTimes = Omit<DetectedPeriod, 'period'>;
export type DetectedPeriodSchedule = {
  periods: PeriodTimes[];
  periodCount: number;
  afternoonStart?: string;
  eveningStart?: string;
  detectedFromSource: boolean;
};

const clockText = (minute: number) => [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':');
const orderedTimes = (start: number | null, end: number | null): boolean =>
  start !== null && end !== null && start >= 0 && end > start && end < 1440;

export function mergeDetectedPeriodSchedule(
  detectedPeriods: unknown,
  rawCourses?: unknown,
): Map<number, { start: number | null; end: number | null }> {
  const source = new Map<number, { start: number | null; end: number | null }>();
  const conflictingPeriods = new Set<number>();
  for (const item of Array.isArray(detectedPeriods) ? detectedPeriods : []) {
    const period = parsePositiveInt(item?.period);
    const start = parseTime(String(item?.startTime ?? ''));
    const end = parseTime(String(item?.endTime ?? ''));
    if (period !== null && orderedTimes(start, end)) {
      const prior = source.get(period);
      if (prior && (prior.start !== start || prior.end !== end)) conflictingPeriods.add(period);
      else source.set(period, { start, end });
    }
  }
  for(const period of conflictingPeriods)source.delete(period);
  const inferred = new Map<number, { starts: Set<number>; ends: Set<number> }>();
  for (const item of Array.isArray(rawCourses) ? rawCourses : []) {
    if (!item || item.timeSource === 'periodSchedule') continue;
    const first = parsePositiveInt(item.startPeriod);
    const last = parsePositiveInt(item.endPeriod) ?? first;
    const start = parseTime(String(item.startTime ?? ''));
    const end = parseTime(String(item.endTime ?? ''));
    if (first === null || last === null || last < first || !orderedTimes(start, end)) continue;
    if (!inferred.has(first)) inferred.set(first, { starts: new Set(), ends: new Set() });
    if (!inferred.has(last)) inferred.set(last, { starts: new Set(), ends: new Set() });
    inferred.get(first)!.starts.add(start!);
    inferred.get(last)!.ends.add(end!);
  }
  for (const [period, { starts, ends }] of inferred) {
    if (source.has(period)) continue;
    const start = starts.size === 1 ? [...starts][0] : null;
    const end = ends.size === 1 ? [...ends][0] : null;
    if ((start !== null || end !== null) && (start === null || end === null || start < end)) source.set(period, { start, end });
  }
  return source;
}

export function buildPeriodScheduleFromLlm(
  detectedPeriods: unknown,
  periodCount: unknown,
  fallbackPeriods: [number, number][] = [],
  rawCourses?: unknown,
): DetectedPeriodSchedule {
  const source = mergeDetectedPeriodSchedule(detectedPeriods, rawCourses);
  const highestPeriod = Math.max(0, ...source.keys());
  const sourceIsOrdered = (count: number) => {
    let previousEnd = -1;
    for (let period = 1; period <= count; period += 1) {
      const times = source.get(period);
      if (!times || !orderedTimes(times.start, times.end) || times.start! < previousEnd) return false;
      previousEnd = times.end!;
    }
    return count > 0 && source.size === count;
  };
  const explicitCount = parsePositiveInt(periodCount);
  const coursePeriods = new Set<number>();
  for (const item of Array.isArray(rawCourses) ? rawCourses : []) {
    if (!item || item.timeSource === 'periodSchedule') continue;
    const first = parsePositiveInt(item.startPeriod);
    const last = parsePositiveInt(item.endPeriod) ?? first;
    if (first !== null && last !== null) {
      for (let period = first; period <= last; period += 1) coursePeriods.add(period);
    }
  }
  const sourceCount = explicitCount ?? (sourceIsOrdered(highestPeriod)
    ? highestPeriod
    : coursePeriods.size >= 2 ? Math.max(...coursePeriods) : fallbackPeriods.length);
  const count = sourceCount || fallbackPeriods.length;
  const fallback = fallbackPeriods.slice(0, count)
    .filter(([start, end]) => orderedTimes(start, end))
    .map(([start, end]) => ({ startTime: clockText(start), endTime: clockText(end) }));
  if (!sourceIsOrdered(count)) return { periods: fallback, periodCount: count, detectedFromSource: false };
  const periods = Array.from({ length: count }, (_, index) => {
    const times = source.get(index + 1)!;
    return { startTime: clockText(times.start!), endTime: clockText(times.end!) };
  });
  const afternoon = periods.find(period => parseTime(period.startTime)! >= 12 * 60 && parseTime(period.startTime)! < 18 * 60);
  const evening = periods.find(period => parseTime(period.startTime)! >= 18 * 60);
  return {
    periods,
    periodCount: count,
    ...(afternoon ? { afternoonStart: afternoon.startTime } : {}),
    ...(evening ? { eveningStart: evening.startTime } : {}),
    detectedFromSource: true,
  };
}

export function normalizeLlmScheduleCourses(
  rawCourses: unknown,
  termStart: string,
  periodTable?: [number, number][],
  detectedPeriods?: ReadonlyArray<PeriodTimes | undefined>,
): ScheduleCourse[] {
  if (!Array.isArray(rawCourses)) return [];
  const safeTermStart = normalizeIsoDate(termStart);
  const courses: ScheduleCourse[] = [];
  const seen = new Set<string>();
  for (const value of rawCourses as LlmScheduleCourseInput[]) {
    if (!value || typeof value !== 'object' || typeof value.title !== 'string' || typeof value.building !== 'string') continue;
    const sp = parsePositiveInt(value.startPeriod);
    const epRaw = parsePositiveInt(value.endPeriod);
    const ep = sp !== null ? Math.max(sp, epRaw ?? sp) : null;
    const detectedStart = sp === null ? null : parseTime(detectedPeriods?.[sp - 1]?.startTime ?? '');
    const detectedEnd = ep === null ? null : parseTime(detectedPeriods?.[ep - 1]?.endTime ?? '');
    const rawStart = parseTime(String(value.startTime ?? ''));
    const rawEnd = parseTime(String(value.endTime ?? ''));
    const mappedStart = sp === null ? null : detectedStart ?? periodTable?.[sp - 1]?.[0] ?? null;
    const mappedEnd = ep === null ? null : detectedEnd ?? periodTable?.[ep - 1]?.[1] ?? null;
    let start = value.timeSource === 'periodSchedule' ? mappedStart ?? rawStart : rawStart ?? mappedStart;
    let end = value.timeSource === 'periodSchedule' ? mappedEnd ?? rawEnd : rawEnd ?? mappedEnd;
    if (!orderedTimes(start, end) && !orderedTimes(rawStart, rawEnd)) {
      start = mappedStart;
      end = mappedEnd;
    }
    const rawDays = Array.isArray(value.weekdays)
      ? value.weekdays
      : (value as Record<string, unknown>).weekday !== undefined
        ? [(value as Record<string, unknown>).weekday]
        : [];
    const weekdays = [...new Set(
      rawDays
        .map((day) => {
          const n = Number(day);
          if (Number.isInteger(n) && n >= 1 && n <= 7) return n;
          if (typeof day === 'string' && /[一二三四五六日天]/.test(day)) return parseWeekday(day);
          return NaN;
        })
        .filter((day): day is number => Number.isInteger(day) && day >= 1 && day <= 7),
    )];
    const weeksText = String(value.weeksText ?? '').trim();
    const weeks = parseWeeks(weeksText || '1-16周');
    const title = value.title.trim();
    const place = value.building.trim();
    const room = typeof value.room === 'string' && value.room.trim() ? value.room.trim() : undefined;
    const teacher = typeof value.teacher === 'string' && value.teacher.trim() ? value.teacher.trim() : undefined;
    if (!title || !place || start === null || end === null || end <= start || !weekdays.length || !weeks.length) continue;
    for (const weekday of weekdays) {
      for (const group of continuousGroups(weeks)) {
        const valid_from = weekDate(safeTermStart, group[0], weekday);
        const valid_to = weekDate(safeTermStart, group.at(-1)!, weekday);
        const key = `${title}|${weekday}|${valid_from}|${valid_to}|${start}|${end}|${place}|${room ?? ''}|${teacher ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        courses.push({
          title,
          weekdays: [weekday],
          valid_from,
          valid_to,
          time: start,
          end_time: end,
          place,
          ...(room ? { room } : {}),
          ...(teacher ? { teacher } : {}),
          ...(weeksText ? { weeks_text: weeksText } : {}),
          ...(sp !== null && ep !== null ? { start_period: sp, end_period: ep } : {}),
          delivery: value.delivery === 'online' ? 'online' : 'offline',
          source: 'llm',
        });
      }
    }
  }
  return courses;
}

function parseWeekday(value: string): number {
  const numeric = Number(value);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 7) return numeric;
  const day = value.match(/[一二三四五六日天]/)?.[0];
  return day ? ({ 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 } as Record<string, number>)[day] : 1;
}

export function parseScheduleText(content: string, options: ScheduleOptions): ScheduleParseResult {
  const courses: ScheduleCourse[] = [];
  const unmapped: string[] = [];
  const times = options.periods ?? periods(options.templateId ?? 'general_12');
  if (/BEGIN:VCALENDAR/.test(content)) {
    const events = content.split(/BEGIN:VEVENT/).slice(1);
    for (const event of events) {
      const get = (name: string) => event.match(new RegExp(`^${name}(?:;[^:]*)?:(.+)$`, 'm'))?.[1]?.trim() ?? '';
      const startText = get('DTSTART'); const endText = get('DTEND');
      const startDate = startText.slice(0, 8); const endDate = (endText || startText).slice(0, 8);
      const date = `${startDate.slice(0, 4)}-${startDate.slice(4, 6)}-${startDate.slice(6, 8)}`;
      const endDateText = `${endDate.slice(0, 4)}-${endDate.slice(4, 6)}-${endDate.slice(6, 8)}`;
      if (!/^\d{8}$/.test(startDate)) continue;
      const title = get('SUMMARY').replace(/\\,/g, ',').replace(/\\n/g, ' ');
      const location = get('LOCATION'); const online = deliveryFrom(`${title} ${location}`) === 'online';
      const mappedPlace = canonicalRoom(location, options.catalog) ?? (online ? '线上课堂' : null);
      if (!mappedPlace) {
        if (location || title) unmapped.push(location || title);
        if (!options.allowUnmapped) continue;
      }
      const place = mappedPlace ?? (location.trim() || '待补充地点');
      const startTime = startText.length >= 13 ? Number(startText.slice(9, 11)) * 60 + Number(startText.slice(11, 13)) : 480;
      const endTime = endText.length >= 13 ? Number(endText.slice(9, 11)) * 60 + Number(endText.slice(11, 13)) : startTime + 100;
      courses.push({ weekdays: [dateWeekday(date)], valid_from: date, valid_to: endDateText, time: startTime, end_time: endTime, place, room: location, title, delivery: online ? 'online' : 'offline', source: 'ics' });
    }
  } else if (/开始节|课程名称|课程名/.test(content.split(/\r?\n/)[0] ?? '')) {
    const rows = csvRows(content); const headers = rows.shift() ?? [];
    for (const row of rows) {
      const title = csvValue(row, headers, ['课程名称', '课程名', '课程']);
      const rawStartPeriod = csvValue(row, headers, ['开始节数', '开始节', '节次', '节数']);
      const rawEndPeriod = csvValue(row, headers, ['结束节数', '结束节']);
      const periodNums = (rawStartPeriod.match(/\d+/g) ?? []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 30);
      const startPeriod = periodNums[0] ?? NaN;
      const endPeriod = Number(rawEndPeriod.match(/\d+/)?.[0] ?? NaN) || periodNums.at(-1) || startPeriod;
      const weekday = parseWeekday(csvValue(row, headers, ['星期', '周几', '星期几']));
      const rawPlace = csvValue(row, headers, ['地点', '上课地点', '教室', '上课教室']);
      const explicitRoom = csvValue(row, headers, ['教室号', '房间号', 'room', '门牌']);
      const teacher = csvValue(row, headers, ['老师', '教师', '任课教师', '授课教师', '主讲教师', 'teacher']);
      const rawTime = csvValue(row, headers, ['上课时间', '时间']);
      const mappedPlace = canonicalRoom(`${rawPlace} ${title}`, options.catalog) ?? (deliveryFrom(`${rawPlace} ${title}`) === 'online' ? '线上课堂' : null);
      if (!mappedPlace) {
        if (rawPlace || title) unmapped.push(rawPlace || title);
        if (!options.allowUnmapped || !title.trim()) continue;
      }
      const place = mappedPlace ?? (rawPlace.trim() || '待补充地点');
      const room = explicitRoom || (mappedPlace ? extractRoomSuffix(rawPlace, mappedPlace) : '');
      const validPeriods = Number.isInteger(startPeriod) && startPeriod >= 1 && Number.isInteger(endPeriod) && endPeriod >= startPeriod;
      const start = parseTime(rawTime.split(/[-–~]/)[0] ?? '') ?? (validPeriods ? times[startPeriod - 1]?.[0] : undefined);
      const end = parseTime(rawTime.split(/[-–~]/)[1] ?? '') ?? (validPeriods ? times[endPeriod - 1]?.[1] : undefined);
      const rawWeeksText = csvValue(row, headers, ['周数', '周次', '上课周次', '上课周', '周']);
      const weeks = parseWeeks(rawWeeksText);
      const day = weekday || 1;
      for (const group of continuousGroups(weeks)) {
        courses.push({
          weekdays: [day],
          valid_from: weekDate(options.termStart, group[0], day),
          valid_to: weekDate(options.termStart, group.at(-1)!, day),
          time: start ?? 480,
          end_time: end ?? (start ?? 480) + 100,
          place,
          room,
          ...(teacher ? { teacher } : {}),
          ...(rawWeeksText ? { weeks_text: rawWeeksText } : {}),
          ...(validPeriods ? { start_period: startPeriod, end_period: endPeriod } : {}),
          title,
          delivery: place === '线上课堂' ? 'online' : 'offline',
          source: 'csv',
        });
      }
    }
  } else {
    const pattern = /第\s*(\d+(?:\s*[-–~至]\s*\d+)?)\s*周\s*(?:周|星期)([一二三四五六日天])\s*(\d{1,2}:\d{2})\s*[-–~至]\s*(\d{1,2}:\d{2})\s*(.*?)\s*(李四光实验楼|李四光楼|第三教学楼|三教|敬信教学楼|敬信楼|经信教学楼|经信楼|逸夫教学楼|逸夫楼|体育场|地质学基础实验室\s*139|403\s*实验室|线上|网课)/;
    const days: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
    for (const line of content.split(/\r?\n/)) {
      const match = pattern.exec(line);
      if (!match) continue;
      const [, weekText, weekdayText, startText, endText, title, rawPlace] = match;
      const mappedPlace = canonicalRoom(rawPlace, options.catalog) ?? (deliveryFrom(rawPlace) === 'online' ? '线上课堂' : null);
      if (!mappedPlace) {
        if (rawPlace) unmapped.push(rawPlace);
        if (!options.allowUnmapped) continue;
      }
      const place = mappedPlace ?? rawPlace.trim();
      for (const group of continuousGroups(parseWeeks(weekText))) {
        courses.push({ weekdays: [days[weekdayText]], valid_from: weekDate(options.termStart, group[0], days[weekdayText]), valid_to: weekDate(options.termStart, group.at(-1)!, days[weekdayText]), time: parseTime(startText) ?? 480, end_time: parseTime(endText) ?? 580, place, title: title.trim(), delivery: place === '线上课堂' ? 'online' : 'offline', source: 'text' });
      }
    }
  }
  return { courses, conflicts: detectScheduleConflicts(courses), unmapped: [...new Set(unmapped)] };
}

export type WeeklyWindow = { date: string; start: number; end: number; from: string; to: string; commute: number; freeMinutes: number; level: 'red' | 'yellow' | 'green' | 'blue'; courses: [string, string] };
function routeMinutes(edges: [string, string, number][] | undefined, from: string, to: string, mode: MobilityMode | undefined): number {
  if (from === to) return 0;
  const graph = new Map<string, [string, number][]>();
  for (const [left, right, rawMinutes] of edges ?? []) {
    const minutes = mode === 'bike' && rawMinutes > 3 ? Math.max(2, Math.round(rawMinutes * 0.45))
      : mode === 'snow' ? Math.ceil(rawMinutes * 1.35) : rawMinutes;
    graph.set(left, [...(graph.get(left) ?? []), [right, minutes]]);
    graph.set(right, [...(graph.get(right) ?? []), [left, minutes]]);
  }
  const distance = new Map([[from, 0]]);
  const pending = new Set([from]);
  while (pending.size) {
    const current = [...pending].reduce((best, node) => (distance.get(node) ?? Infinity) < (distance.get(best) ?? Infinity) ? node : best);
    pending.delete(current);
    const elapsed = distance.get(current) ?? Infinity;
    if (current === to) return elapsed;
    for (const [neighbor, minutes] of graph.get(current) ?? []) {
      if (elapsed + minutes < (distance.get(neighbor) ?? Infinity)) {
        distance.set(neighbor, elapsed + minutes);
        pending.add(neighbor);
      }
    }
  }
  return Infinity;
}
export function analyzeWeeklyWindows(catalog: CampusCourse[], options: { referenceDate: string; buffer: number; mobility?: MobilityMode; edges?: [string, string, number][] }): WeeklyWindow[] {
  const windows: WeeklyWindow[] = [];
  const weekStart = dateAdd(options.referenceDate, 1 - dateWeekday(options.referenceDate));
  for (let offset = 0; offset < 7; offset += 1) {
    const date = dateAdd(weekStart, offset);
    const day = dateWeekday(date);
    const today = catalog.filter((course) => course.weekdays.includes(day) && course.valid_from <= date && course.valid_to >= date)
      .sort((a, b) => a.time - b.time);
    for (let index = 0; index < today.length - 1; index += 1) {
      const first = today[index]; const next = today[index + 1];
      const available = next.time - (first.end_time ?? first.time + 100);
      const commute = first.delivery === 'online' || next.delivery === 'online' ? 0
        : routeMinutes(options.edges, first.place, next.place, options.mobility);
      const freeMinutes = Math.max(0, available - commute - options.buffer);
      const level = freeMinutes < 8 ? 'red' : freeMinutes < 25 ? 'yellow' : freeMinutes < 91 ? 'green' : 'blue';
      windows.push({ date, start: first.end_time ?? first.time + 100, end: next.time - commute - options.buffer, from: first.place, to: next.place, commute, freeMinutes, level, courses: [first.title ?? '', next.title ?? ''] });
    }
  }
  return windows;
}

export function detectRoomSwitchAlerts(catalog: CampusCourse[], referenceDate: string): { title: string; weekday: number; from: string; to: string; date: string; online: boolean }[] {
  const alerts: { title: string; weekday: number; from: string; to: string; date: string; online: boolean }[] = [];
  const weekStart = dateAdd(referenceDate, 1 - dateWeekday(referenceDate));
  const activeCourses = (monday: string) => {
    const active = new Map<string, CampusCourse[]>();
    for (const course of catalog) {
      if (!course.title) continue;
      for (const weekday of course.weekdays) {
        const classDate = dateAdd(monday, weekday - 1);
        if (course.valid_from <= classDate && course.valid_to >= classDate) {
          const key = `${course.title}|${weekday}|${course.time}`;
          active.set(key, [...(active.get(key) ?? []), course]);
        }
      }
    }
    return active;
  };
  const thisWeek = activeCourses(weekStart);
  const nextMonday = dateAdd(weekStart, 7);
  const nextWeek = activeCourses(nextMonday);
  for (const [key, currentCourses] of thisWeek) {
    for (const current of currentCourses) {
      for (const upcoming of nextWeek.get(key) ?? []) {
        if (current.place === upcoming.place && current.room === upcoming.room && current.delivery === upcoming.delivery) continue;
        const weekday = current.weekdays[0];
        const alertDate = dateAdd(nextMonday, weekday - 1);
        if (!alerts.some((alert) => alert.title === current.title && alert.weekday === weekday && alert.from === current.place && alert.to === upcoming.place && alert.date === alertDate)) {
          alerts.push({ title: current.title!, weekday, from: current.place, to: upcoming.place, date: alertDate, online: upcoming.delivery === 'online' });
        }
      }
    }
  }
  return alerts;
}

export type LongTask = { id: string; label: string; minutes: number; place?: string };
export type TaskChunk = { taskId: string; label: string; date: string; start: number; end: number; minutes: number; level: 'green' | 'blue' };
function shortestRoute(edges: [string, string, number][], from: string, to: string): number {
  if (!from || !to || from === to) return 0;
  const graph = new Map<string, [string, number][]>();
  for (const [left, right, minutes] of edges) {
    graph.set(left, [...(graph.get(left) ?? []), [right, minutes]]);
    graph.set(right, [...(graph.get(right) ?? []), [left, minutes]]);
  }
  const pending = new Set([from]); const distances = new Map([[from, 0]]);
  while (pending.size) {
    const current = [...pending].reduce((best, place) => (distances.get(place) ?? Infinity) < (distances.get(best) ?? Infinity) ? place : best);
    pending.delete(current);
    const distance = distances.get(current) ?? Infinity;
    if (current === to) return distance;
    for (const [neighbor, minutes] of graph.get(current) ?? []) {
      if (distance + minutes < (distances.get(neighbor) ?? Infinity)) {
        distances.set(neighbor, distance + minutes);
        pending.add(neighbor);
      }
    }
  }
  return Infinity;
}
export function planLongTaskChunks(windows: WeeklyWindow[], longTasks: LongTask[], edges: [string, string, number][]): TaskChunk[] {
  const available = windows.filter((window): window is WeeklyWindow & { level: 'green' | 'blue' } => window.level === 'green' || window.level === 'blue');
  const chunks: TaskChunk[] = [];
  for (const task of longTasks) {
    let remaining = Math.max(0, Math.min(360, task.minutes));
    for (const window of available) {
      const outbound = shortestRoute(edges, window.from, task.place ?? window.from);
      const inbound = shortestRoute(edges, task.place ?? window.to, window.to);
      const start = window.start + outbound + 5;
      const capacity = Math.max(0, window.end - start - inbound - 5);
      if (capacity < 30) continue;
      let minutes = Math.min(remaining, capacity);
      if (remaining > minutes && remaining - minutes < 30) minutes -= 30 - (remaining - minutes);
      if (minutes < 30) continue;
      chunks.push({ taskId: task.id, label: task.label, date: window.date, start, end: start + minutes, minutes, level: window.level });
      remaining -= minutes;
      if (remaining === 0) break;
    }
  }
  return chunks;
}
