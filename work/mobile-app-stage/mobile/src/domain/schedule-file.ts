import type { ManualCourseInput } from './contracts.ts';
import { convertXlsxBytesToCsvText, decodeUtf8, extractXlsxWorksheetLines } from './xlsx-schedule.ts';
import {
  detectScheduleConflicts,
  extractRoomSuffix,
  normalizeIsoDate,
  parseScheduleText,
  parseWeeks as parseWeeksSpec,
  splitUnmappedPlace,
  type ScheduleCourse,
  type ScheduleOptions,
  type ScheduleParseResult,
} from './schedule-intelligence.ts';

export type ScheduleFileBuilding = {
  id?: string;
  name: string;
  aliases?: readonly string[];
};

export type ScheduleFileOptions = ScheduleOptions & {
  buildings?: readonly (string | ScheduleFileBuilding)[];
};

type JsonRecord = Record<string, unknown>;

const DAY_NAMES: Record<string, number> = {
  '一': 1, '周一': 1, '星期一': 1, 'mon': 1, 'monday': 1,
  '二': 2, '周二': 2, '星期二': 2, 'tue': 2, 'tues': 2, 'tuesday': 2,
  '三': 3, '周三': 3, '星期三': 3, 'wed': 3, 'wednesday': 3,
  '四': 4, '周四': 4, '星期四': 4, 'thu': 4, 'thur': 4, 'thurs': 4, 'thursday': 4,
  '五': 5, '周五': 5, '星期五': 5, 'fri': 5, 'friday': 5,
  '六': 6, '周六': 6, '星期六': 6, 'sat': 6, 'saturday': 6,
  '日': 7, '天': 7, '周日': 7, '星期日': 7, '周天': 7, '星期天': 7, 'sun': 7, 'sunday': 7,
};

const FIELD_NAMES = {
  title: ['title', 'name', 'course', 'courseName', 'courseTitle', 'course_name', 'className', 'lessonName', 'subject', '课程名称', '课程名', '课程'],
  teacher: ['teacher', 'teachers', 'instructor', 'lecturer', 'teacherName', 'teacher_name', '老师', '教师', '任课教师', '授课教师', '主讲教师'],
  place: ['place', 'building', 'location', 'classroom', 'roomName', 'address', '地点', '教学楼', '上课地点', '教学地点', '教室', '上课教室'],
  room: ['room', 'classroomNo', 'roomNumber', 'classroom_number', '教室号', '房间号', '门牌'],
  weekday: ['weekday', 'weekDay', 'dayOfWeek', 'day', 'week_day', '星期', '周几', '星期几'],
  weekdays: ['weekdays', 'weekDays', 'days', 'dayOfWeeks', '上课星期', '星期数组'],
  start: ['startTime', 'start_time', 'beginTime', 'begin_time', 'time', '上课时间', '开始时间'],
  end: ['endTime', 'end_time', 'finishTime', 'finish_time', '结束时间'],
  startPeriod: ['startPeriod', 'startSection', 'startNode', 'start_period', 'start_section', 'start_node', 'beginSection', 'section', 'sections', 'period', 'periods', '开始节数', '起始节数', '开始节', '起始节', '开始节次', '起始节次', '节次', '上课节次'],
  endPeriod: ['endPeriod', 'endSection', 'end_period', 'end_section', 'finishSection', '结束节数', '终止节数', '结束节', '终止节', '结束节次'],
  count: ['step', 'periodCount', 'sectionCount', 'length', '节数', '持续节数'],
  weeks: ['weeks', 'week', 'weeksText', 'weekText', 'week_range', 'weekRange', 'weeks_text', '周数', '周次', '上课周次', '上课周', '起止周', '授课周次', '周'],
  weekType: ['weekType', 'week_type', 'parity', 'oddEven', 'type', '单双周'],
  firstWeek: ['startWeek', 'weekStart', 'firstWeek', 'start_week', 'week_start', '开始周', '起始周'],
  lastWeek: ['endWeek', 'weekEnd', 'lastWeek', 'end_week', 'week_end', '结束周'],
  validFrom: ['valid_from', 'validFrom', 'dateStart', 'startDate', 'start_date', '开始日期'],
  validTo: ['valid_to', 'validTo', 'dateEnd', 'endDate', 'end_date', '结束日期'],
  delivery: ['delivery', 'mode', 'teachingMode', '授课方式'],
};

function normalizedKey(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

function findField(record: JsonRecord, names: readonly string[]): unknown {
  const keys = Object.keys(record);
  for (const name of names) {
    const key = keys.find((candidate) => normalizedKey(candidate) === normalizedKey(name));
    if (key !== undefined && record[key] !== null && record[key] !== undefined) return record[key];
  }
  return undefined;
}

function textValue(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
  return '';
}

function parseWeekday(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) {
    if (value >= 1 && value <= 7) return value;
    if (value === 0) return 7;
    return null;
  }
  const text = textValue(value).trim().toLocaleLowerCase();
  if (/^[1-7]$/.test(text)) return Number(text);
  if (text === '0') return 7;
  const match = text.match(/(?:周|星期)?([一二三四五六日天])$/);
  if (match) return DAY_NAMES[match[1]] ?? null;
  return DAY_NAMES[text] ?? null;
}

function parseWeekdays(record: JsonRecord): number[] {
  const value = findField(record, FIELD_NAMES.weekdays) ?? findField(record, FIELD_NAMES.weekday);
  const values = Array.isArray(value)
    ? value
    : typeof value === 'string' && /[,，;；|]/.test(value)
      ? value.split(/[,，;；|]/)
      : [value];
  return [...new Set(values.map(parseWeekday).filter((day): day is number => day !== null))].sort((a, b) => a - b);
}

function parseTime(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0 && value < 1440) return value;
  const text = textValue(value);
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function parseTimeRange(value: unknown): [number, number] | null {
  const match = textValue(value).match(/(\d{1,2}:\d{2})(?::\d{2})?\s*[-–~至到]\s*(\d{1,2}:\d{2})(?::\d{2})?/);
  if (!match) return null;
  const start = parseTime(match[1]);
  const end = parseTime(match[2]);
  return start !== null && end !== null && end > start ? [start, end] : null;
}

function defaultPeriods(templateId = 'general_12'): [number, number][] {
  if (templateId === 'jlu_standard') {
    return [[480, 530], [530, 580], [600, 650], [650, 700], [810, 860], [860, 910], [930, 980], [980, 1030], [1110, 1160], [1160, 1210], [1210, 1265]];
  }
  if (templateId === 'thu_six' || templateId === 'thu_standard') {
    return [[480, 575], [585, 680], [810, 905], [915, 1010], [1080, 1175], [1185, 1280]];
  }
  return [[480, 525], [530, 575], [600, 645], [650, 695], [810, 855], [860, 905], [930, 975], [980, 1025], [1080, 1125], [1130, 1175], [1200, 1245], [1250, 1295]];
}

function parsePeriod(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 30) return value;
  const match = textValue(value).match(/\d+/);
  if (!match) return null;
  const period = Number(match[0]);
  return period >= 1 && period <= 30 ? period : null;
}

function parsePeriodRange(record: JsonRecord): [number, number] | null {
  const rawStart = findField(record, FIELD_NAMES.startPeriod);
  const rawEnd = findField(record, FIELD_NAMES.endPeriod);
  const rawStartText = textValue(rawStart);
  const rangeNums = (rawStartText.match(/\d+/g) ?? []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 30);
  const start = parsePeriod(rawStart) ?? rangeNums[0] ?? null;
  let end = parsePeriod(rawEnd);
  const count = parsePeriod(findField(record, FIELD_NAMES.count));
  if (start === null) return null;
  if (end === null && rangeNums.length >= 2 && rangeNums.at(-1)! >= start) end = rangeNums.at(-1)!;
  if (end === null && count !== null) end = start + count - 1;
  if (end === null) end = start;
  return end >= start && end <= 30 ? [start, end] : null;
}

function parseWeeks(value: unknown, record: JsonRecord): number[] {
  const startValue = Number(textValue(findField(record, FIELD_NAMES.firstWeek)));
  const endValue = Number(textValue(findField(record, FIELD_NAMES.lastWeek)));
  const raw = textValue(value);
  let weeks = parseWeeksSpec(raw);
  if (!weeks.length) {
    if (Number.isInteger(startValue) && startValue >= 1 && Number.isInteger(endValue) && endValue >= startValue && endValue <= 60) {
      weeks = Array.from({ length: endValue - startValue + 1 }, (_, i) => startValue + i);
    } else if (Number.isInteger(startValue) && startValue >= 1 && startValue <= 60) {
      weeks = [startValue];
    }
  }
  const weekTypeRaw = textValue(findField(record, FIELD_NAMES.weekType)).toLocaleLowerCase();
  if (weekTypeRaw === '1' || /单|單|odd/.test(weekTypeRaw)) {
    weeks = weeks.filter((week) => week % 2 === 1);
  } else if (weekTypeRaw === '2' || /双|雙|even/.test(weekTypeRaw)) {
    weeks = weeks.filter((week) => week % 2 === 0);
  }
  return weeks;
}

function contiguousRanges(weeks: number[]): [number, number][] {
  const ranges: [number, number][] = [];
  for (const week of weeks) {
    const previous = ranges.at(-1);
    if (previous && previous[1] + 1 === week) previous[1] = week;
    else ranges.push([week, week]);
  }
  return ranges;
}

function dateAfter(date: string, days: number): string {
  const result = new Date(`${date}T00:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

function isScheduleCourse(value: unknown): value is ScheduleCourse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const course = value as JsonRecord;
  return Array.isArray(course.weekdays) && typeof course.time === 'number'
    && typeof course.end_time === 'number' && typeof course.place === 'string'
    && typeof course.title === 'string' && typeof course.valid_from === 'string'
    && typeof course.valid_to === 'string';
}

function detectCsvDelimiter(content: string): ',' | '\t' | ';' {
  const firstLine = content.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
  const commas = (firstLine.match(/,/g) ?? []).length;
  const tabs = (firstLine.match(/\t/g) ?? []).length;
  const semis = (firstLine.match(/;/g) ?? []).length;
  if (tabs > commas && tabs >= semis) return '\t';
  if (semis > commas && semis > tabs) return ';';
  return ',';
}

function csvRecords(content: string): JsonRecord[] {
  const delimiter = detectCsvDelimiter(content);
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    for (let index = 0; index < line.length; index += 1) {
      const character = line[index];
      if (character === '"' && line[index + 1] === '"' && quoted) {
        cell += '"';
        index += 1;
      } else if (character === '"') {
        quoted = !quoted;
      } else if (character === delimiter && !quoted) {
        row.push(cell.trim());
        cell = '';
      } else {
        cell += character;
      }
    }
    if (quoted) {
      cell += '\n';
      continue;
    }
    row.push(cell.trim());
    if (row.some(Boolean)) rows.push(row);
    row = [];
    cell = '';
  }
  if (row.length || cell) {
    row.push(cell.trim());
    if (row.some(Boolean)) rows.push(row);
  }
  const headers = rows.shift() ?? [];
  return rows.map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ''])));
}

function findCourseRows(value: unknown, depth = 0): JsonRecord[] {
  if (depth > 5 || !value || typeof value !== 'object') return [];
  if (Array.isArray(value)) {
    const records = value.filter((entry): entry is JsonRecord => Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)));
    if (records.some((record) => findField(record, FIELD_NAMES.title) !== undefined)) return records;
    for (const entry of value) {
      const nested = findCourseRows(entry, depth + 1);
      if (nested.length) return nested;
    }
    return [];
  }
  const record = value as JsonRecord;
  for (const key of ['courses', 'courseList', 'course_list', 'courseData', 'course_data', 'courseRecords', 'lessons', 'schedule', 'rows', 'list', 'data', 'timetable', 'classes']) {
    if (record[key] !== undefined) {
      const nested = findCourseRows(record[key], depth + 1);
      if (nested.length) return nested;
    }
  }
  return [];
}

function findPeriodRows(value: unknown, depth = 0): JsonRecord[] {
  if (depth > 6 || !value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap((entry) => findPeriodRows(entry, depth + 1));
  const record = value as JsonRecord;
  const hasPeriod = findField(record, FIELD_NAMES.startPeriod) !== undefined
    || findField(record, FIELD_NAMES.start) !== undefined;
  const hasDay = findField(record, FIELD_NAMES.weekday) !== undefined
    || findField(record, FIELD_NAMES.weekdays) !== undefined;
  if (hasPeriod && hasDay) return [record];
  return Object.values(record).flatMap((entry) => findPeriodRows(entry, depth + 1));
}

function wakeUpRows(value: unknown): JsonRecord[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const root = value as JsonRecord;
  const rawNames = root.courseNames ?? root.courseNameList ?? root.course_name_list
    ?? root.classNames ?? root.subjectNames
    ?? (Array.isArray(root.courses) && root.courses.every((entry) => typeof entry === 'string') ? root.courses : undefined);
  if (!Array.isArray(rawNames)) return [];
  const names = rawNames.map((entry) => {
    if (typeof entry === 'string') return entry;
    return entry && typeof entry === 'object'
      ? textValue(findField(entry as JsonRecord, FIELD_NAMES.title))
      : '';
  });
  if (!names.some(Boolean)) return [];
  const periodSource = root.coursePeriods ?? root.coursePeriod ?? root.periodList ?? root.courseTimes
    ?? root.classPeriods ?? root.courseData ?? root.schedule ?? root.timetable ?? root.data ?? root.lessons;
  const periodRows = findPeriodRows(periodSource);
  return periodRows.map((period, index) => {
    const existingTitle = textValue(findField(period, FIELD_NAMES.title));
    if (existingTitle) return period;
    const rawIndex = findField(period, ['courseIndex', 'courseId', 'courseNo', 'course_index', '课程索引']);
    const parsedIndex = Number(rawIndex);
    const nameIndex = Number.isInteger(parsedIndex) && parsedIndex >= 0 && parsedIndex < names.length
      ? parsedIndex
      : Number.isInteger(parsedIndex) && parsedIndex > 0 && parsedIndex <= names.length
        ? parsedIndex - 1
        : names.length === 1 ? 0 : index;
    const title = names[nameIndex];
    return title ? { ...period, title } : period;
  });
}

function expandCourseRows(value: unknown): JsonRecord[] {
  const rows = findCourseRows(value);
  const expanded = rows.flatMap((row) => {
    const title = textValue(findField(row, FIELD_NAMES.title));
    const periods = row.coursePeriods ?? row.coursePeriod ?? row.courseTimes ?? row.periods ?? row.times ?? row.sections;
    const periodRows = findPeriodRows(periods);
    if (!title || !periodRows.length) return [row];
    return periodRows.map((period) => ({ ...row, ...period, title }));
  });
  return expanded.length ? expanded : wakeUpRows(value);
}

function buildingsFromOptions(buildings: ScheduleFileOptions['buildings']): ScheduleFileBuilding[] | null {
  if (!buildings) return null;
  return buildings.map((building) => typeof building === 'string' ? { name: building } : building)
    .filter((building) => typeof building.name === 'string' && building.name.trim().length > 0);
}

const ONLINE_PLACE_PATTERN = /线上|网课|在线|腾讯会议|钉钉|\bonline\b/i;

function buildingAliasVariants(building: ScheduleFileBuilding): string[] {
  const set = new Set<string>();
  for (const item of [building.name, ...(building.aliases ?? [])]) {
    const clean = item.trim();
    if (!clean) continue;
    set.add(clean);
    if (clean.endsWith('教学楼') && clean.length > 3) {
      set.add(`${clean.slice(0, -3)}楼`);
    }
  }
  return [...set];
}

function mapBuildingMatch(
  rawValue: string,
  buildings: ScheduleFileBuilding[] | null,
): { name: string; aliases: readonly string[] } | null {
  if (!rawValue.trim()) return null;
  if (!buildings) return { name: rawValue.trim(), aliases: [] };
  const raw = normalizedKey(rawValue);
  const rawIsLab = /实验楼|实验室/.test(rawValue);
  const matches = buildings.flatMap((building) => buildingAliasVariants(building)
    .map((aliasText) => ({ building, aliasText, alias: normalizedKey(aliasText) }))
    .filter(({ building, aliasText, alias }) => {
      if (raw !== alias && !raw.includes(alias)) return false;
      if (rawIsLab && !/实验/.test(building.name) && !/实验/.test(aliasText) && !aliasText.endsWith('楼')) {
        return false;
      }
      return true;
    })
    .map(({ building, alias }) => ({ name: building.name.trim(), aliases: building.aliases ?? [], length: alias.length })));
  matches.sort((a, b) => b.length - a.length);
  const best = matches[0];
  if (!best) return null;
  return matches.some((match) => match.length === best.length && match.name !== best.name) ? null : best;
}

function normalizeImportedDates(course: ScheduleCourse, termStart: string): ScheduleCourse {
  const validFrom = normalizeIsoDate(course.valid_from, termStart);
  const validTo = normalizeIsoDate(course.valid_to, validFrom);
  return { ...course, valid_from: validFrom, valid_to: validTo < validFrom ? validFrom : validTo };
}

export function normalizeScheduleCoursesWithBuildings(
  courses: ScheduleCourse[],
  unmapped: string[],
  rawBuildings: ScheduleFileOptions['buildings'],
  allowUnmapped = false,
): { courses: ScheduleCourse[]; unmapped: string[] } {
  return normalizeMappedBuildings(courses, unmapped, buildingsFromOptions(rawBuildings), allowUnmapped);
}

function normalizeMappedBuildings(
  courses: ScheduleCourse[],
  unmapped: string[],
  buildings: ScheduleFileBuilding[] | null,
  allowUnmapped = false,
): { courses: ScheduleCourse[]; unmapped: string[] } {
  const cleanedUnmapped: string[] = [];
  for (const item of unmapped) {
    const trimmed = String(item ?? '').trim();
    if (!trimmed || ONLINE_PLACE_PATTERN.test(trimmed)) continue;
    const split = splitUnmappedPlace(trimmed);
    cleanedUnmapped.push(split.building || trimmed);
  }
  if (!buildings) {
    return {
      courses: courses.map((course) => (
        course.delivery === 'online' || ONLINE_PLACE_PATTERN.test(course.place)
          ? { ...course, delivery: 'online', place: '线上课堂' }
          : course
      )),
      unmapped: [...new Set(cleanedUnmapped.filter(Boolean))],
    };
  }
  const mapped: ScheduleCourse[] = [];
  for (const course of courses) {
    if (course.delivery === 'online' || ONLINE_PLACE_PATTERN.test(course.place)) {
      mapped.push({ ...course, delivery: 'online', place: '线上课堂' });
      continue;
    }
    const matched = mapBuildingMatch(course.place, buildings)
      ?? mapBuildingMatch(`${course.place} ${course.room ?? ''}`, buildings);
    if (!matched) {
      const rawPlace = course.place.trim() || course.room?.trim() || '';
      const split = splitUnmappedPlace(rawPlace);
      const cleanBuilding = split.building || rawPlace;
      const existingRoom = course.room?.trim() || '';
      const mergedUnmappedRoom = existingRoom
        ? (split.room && !existingRoom.includes(split.room) ? `${split.room} ${existingRoom}`.trim() : existingRoom)
        : split.room;
      if (cleanBuilding && !ONLINE_PLACE_PATTERN.test(cleanBuilding)) cleanedUnmapped.push(cleanBuilding);
      if (allowUnmapped && cleanBuilding) {
        mapped.push({
          ...course,
          place: cleanBuilding,
          ...(mergedUnmappedRoom ? { room: mergedUnmappedRoom } : {}),
        });
      }
      continue;
    }
    const extractedRoom = extractRoomSuffix(course.place, matched.name, matched.aliases);
    const existingRoom = course.room?.trim() || '';
    const mergedRoom = existingRoom
      ? (extractedRoom && !existingRoom.includes(extractedRoom) ? `${extractedRoom} ${existingRoom}`.trim() : existingRoom)
      : extractedRoom;
    mapped.push({
      ...course,
      place: matched.name,
      ...(mergedRoom ? { room: mergedRoom } : {}),
    });
  }
  const known = new Set(buildings.flatMap((building) => buildingAliasVariants(building)).map(normalizedKey));
  return {
    courses: mapped,
    unmapped: [...new Set(cleanedUnmapped.filter((place) => place && !ONLINE_PLACE_PATTERN.test(place) && !known.has(normalizedKey(place))))],
  };
}

function coursesFromJson(value: unknown, options: ScheduleFileOptions, termStart: string): { courses: ScheduleCourse[]; unmapped: string[] } {
  if (!value || typeof value !== 'object') throw new Error('未识别的课表 JSON，文件应包含课程数组。');
  const rows = expandCourseRows(value);
  if (!rows.length) throw new Error('课表 JSON 不包含可识别的课程记录。');
  const periods = options.periods ?? defaultPeriods(options.templateId);
  const courses: ScheduleCourse[] = [];
  const unmapped: string[] = [];
  for (const record of rows) {
    if (isScheduleCourse(record)) {
      courses.push({ ...record, weekdays: [...record.weekdays], source: record.source ?? 'json' });
      continue;
    }
    const title = textValue(findField(record, FIELD_NAMES.title));
    const teacher = textValue(findField(record, FIELD_NAMES.teacher));
    const rawPlaceValue = textValue(findField(record, FIELD_NAMES.place));
    const deliveryText = textValue(findField(record, FIELD_NAMES.delivery));
    const online = /线上|网课|在线|腾讯会议|钉钉|online/i.test(`${rawPlaceValue} ${deliveryText}`);
    const rawPlace = rawPlaceValue || (online ? '线上课堂' : '');
    const room = textValue(findField(record, FIELD_NAMES.room));
    const weekdays = parseWeekdays(record);
    const startValue = findField(record, FIELD_NAMES.start);
    const endValue = findField(record, FIELD_NAMES.end);
    const timeRange = parseTimeRange(startValue);
    const startPeriod = parsePeriodRange(record);
    const startTime = parseTime(startValue) ?? timeRange?.[0] ?? (startPeriod ? periods[startPeriod[0] - 1]?.[0] : null);
    const endTime = parseTime(endValue) ?? timeRange?.[1] ?? (startPeriod ? periods[startPeriod[1] - 1]?.[1] : null);
    if (!title || !rawPlace || !weekdays.length || startTime === null || endTime === null || endTime <= startTime) {
      if (rawPlace && title) unmapped.push(rawPlace);
      continue;
    }
    const place = rawPlace;
    const fromText = findField(record, FIELD_NAMES.validFrom);
    const toText = findField(record, FIELD_NAMES.validTo);
    const weeks = parseWeeks(findField(record, FIELD_NAMES.weeks), record);
    const weekText = textValue(findField(record, FIELD_NAMES.weeks));
    const weekTypeText = textValue(findField(record, FIELD_NAMES.weekType));
    const formattedWeeksText = weekText
      || (weeks.length ? `${weeks[0]}${weeks.length > 1 ? `-${weeks.at(-1)}` : ''}周${weekTypeText === '1' ? '(单)' : weekTypeText === '2' ? '(双)' : ''}` : '');
    const ranges = weeks.length ? contiguousRanges(weeks) : [];
    const extraMeta = {
      ...(room ? { room } : {}),
      ...(teacher ? { teacher } : {}),
      ...(formattedWeeksText ? { weeks_text: formattedWeeksText } : {}),
      ...(startPeriod ? { start_period: startPeriod[0], end_period: startPeriod[1] } : {}),
    };
    for (const weekday of weekdays) {
      if (ranges.length) {
        for (const [firstWeek, lastWeek] of ranges) {
          const start = dateAfter(termStart, (firstWeek - 1) * 7 + weekday - 1);
          const end = dateAfter(termStart, (lastWeek - 1) * 7 + weekday - 1);
          courses.push({
            weekdays: [weekday], valid_from: start, valid_to: end, time: startTime, end_time: endTime,
            place, ...extraMeta, title, delivery: online ? 'online' : 'offline', source: 'json',
          });
        }
      } else if (fromText !== undefined || toText !== undefined) {
        const validFrom = normalizeIsoDate(textValue(fromText), termStart);
        const validTo = normalizeIsoDate(textValue(toText), validFrom);
        const firstMatch = (weekday - ((new Date(`${validFrom}T00:00:00Z`).getUTCDay() + 6) % 7 + 1) + 7) % 7;
        const lastWeekday = (new Date(`${validTo}T00:00:00Z`).getUTCDay() + 6) % 7 + 1;
        const lastMatch = (lastWeekday - weekday + 7) % 7;
        const firstDate = dateAfter(validFrom, firstMatch);
        const lastDate = dateAfter(validTo, -lastMatch);
        if (lastDate < firstDate) continue;
        courses.push({
          weekdays: [weekday], valid_from: firstDate, valid_to: lastDate,
          time: startTime, end_time: endTime, place, ...extraMeta, title,
          delivery: online ? 'online' : 'offline', source: 'json',
        });
      } else {
        courses.push({
          weekdays: [weekday], valid_from: dateAfter(termStart, weekday - 1),
          valid_to: dateAfter(termStart, (15 - 1) * 7 + weekday - 1),
          time: startTime, end_time: endTime, place, ...extraMeta, title,
          delivery: online ? 'online' : 'offline', source: 'json',
        });
      }
    }
  }
  return { courses, unmapped };
}

function catalogForBuildings(options: ScheduleFileOptions): NonNullable<ScheduleOptions['catalog']> {
  const catalog = [...(options.catalog ?? [])];
  for (const building of buildingsFromOptions(options.buildings) ?? []) {
    for (const alias of [building.name, ...(building.aliases ?? [])]) {
      if (alias.trim()) catalog.push({ weekdays: [1], valid_from: options.termStart, valid_to: options.termStart, time: 0, place: alias });
    }
  }
  return catalog;
}

function parseCsv(content: string, options: ScheduleFileOptions): { courses: ScheduleCourse[]; unmapped: string[] } {
  const rows = csvRecords(content);
  if (rows.length > 0 && rows.some((record) => findField(record, FIELD_NAMES.title) !== undefined)) {
    try {
      const imported = coursesFromJson(rows, options, normalizeIsoDate(options.termStart));
      if (imported.courses.length > 0) {
        return {
          courses: imported.courses.map((course) => ({ ...course, source: 'csv' })),
          unmapped: imported.unmapped,
        };
      }
    } catch {
      // Fall through to legacy parseScheduleText CSV parser.
    }
  }
  const headers = content.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
  if (/开始节|结束节|课程名称|课程名/.test(headers)) {
    const parsed = parseScheduleText(content, { ...options, catalog: catalogForBuildings(options) });
    return { courses: parsed.courses, unmapped: parsed.unmapped };
  }
  return coursesFromJson(rows, options, normalizeIsoDate(options.termStart));
}

function readIcsProperty(event: string, name: string): string {
  const line = event.split(/\r?\n/).find((value) => value.slice(0, value.indexOf(':')).split(';', 1)[0].toUpperCase() === name);
  if (!line) return '';
  return line.slice(line.indexOf(':') + 1).replace(/\\n/gi, ' ').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\').trim();
}

function unfoldIcs(content: string): string {
  return content.replace(/\r?\n[ \t]/g, '');
}

function parseIcs(content: string, options: ScheduleFileOptions): { courses: ScheduleCourse[]; unmapped: string[] } {
  const unfolded = unfoldIcs(content);
  const events = unfolded.split(/BEGIN:VEVENT/i).slice(1);
  const courses: ScheduleCourse[] = [];
  const unmapped: string[] = [];
  for (const event of events) {
    const startText = readIcsProperty(event, 'DTSTART');
    const endText = readIcsProperty(event, 'DTEND');
    const summary = readIcsProperty(event, 'SUMMARY');
    const location = readIcsProperty(event, 'LOCATION');
    if (!startText) continue;
    const dateText = startText.slice(0, 8);
    if (!/^\d{8}$/.test(dateText)) continue;
    const validFrom = normalizeIsoDate(dateText, normalizeIsoDate(options.termStart));
    const endDateText = endText.slice(0, 8);
    const validTo = /^\d{8}$/.test(endDateText) ? normalizeIsoDate(endDateText, validFrom) : validFrom;
    const startTime = /^\d{8}T\d{4}/.test(startText) ? Number(startText.slice(9, 11)) * 60 + Number(startText.slice(11, 13)) : 480;
    const endTime = /^\d{8}T\d{4}/.test(endText) ? Number(endText.slice(9, 11)) * 60 + Number(endText.slice(11, 13)) : startTime + 100;
    if (endTime <= startTime) continue;
    const online = /线上|网课|在线|腾讯会议|钉钉/i.test(`${summary} ${location}`);
    const place = online ? (location || '线上课堂') : location;
    if (!place) {
      unmapped.push(summary);
      continue;
    }
    courses.push({
      weekdays: [(new Date(`${validFrom}T00:00:00Z`).getUTCDay() + 6) % 7 + 1],
      valid_from: validFrom, valid_to: validTo < validFrom ? validFrom : validTo,
      time: startTime, end_time: endTime, place, title: summary,
      delivery: online ? 'online' : 'offline', source: 'ics',
    });
  }
  return { courses, unmapped };
}

function parseCustomTextLines(content: string, options: ScheduleFileOptions): { courses: ScheduleCourse[]; unmapped: string[] } {
  const buildings = buildingsFromOptions(options.buildings) ?? [];
  const rows: JsonRecord[] = [];
  const unmapped: string[] = [];
  const dayPattern = '(?:星期|周)?([一二三四五六日天]|[1-7])';
  const coursePattern = new RegExp(`^(?:(?:第)?([\\d,，单双雙周至到~–\\-]+)周\\s*)?${dayPattern}\\s+(\\d{1,2}:\\d{2})\\s*[-–~至到]\\s*(\\d{1,2}:\\d{2})\\s+(.+)$`);
  for (const line of content.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean)) {
    const match = coursePattern.exec(line);
    if (!match) continue;
    const [, weeks = '', rawDay, startTime, endTime, tail] = match;
    const weekday = parseWeekday(rawDay);
    if (weekday === null) continue;
    const locationMatches = buildings.flatMap((building) => [building.name, ...(building.aliases ?? [])]
      .filter((alias) => alias.trim())
      .map((alias) => ({ alias, building: building.name, index: tail.toLocaleLowerCase().indexOf(alias.toLocaleLowerCase()) }))
      .filter(({ index }) => index >= 0))
      .sort((left, right) => right.alias.length - left.alias.length);
    const location = locationMatches[0];
    const onlineAt = tail.search(/线上|网课|在线|腾讯会议|钉钉/i);
    let title: string;
    let place: string;
    let room = '';
    let delivery = 'offline';
    if (location) {
      title = tail.slice(0, location.index).trim();
      place = tail.slice(location.index, location.index + location.alias.length).trim();
      room = tail.slice(location.index + location.alias.length).trim();
    } else if (onlineAt >= 0) {
      title = tail.slice(0, onlineAt).trim();
      place = '线上课堂';
      room = tail.slice(onlineAt).trim();
      delivery = 'online';
    } else {
      const parts = tail.split(/\s+/);
      const hasRoom = parts.length > 2 && /^\d+[A-Za-z]?$/.test(parts.at(-1) ?? '');
      const placeIndex = parts.length - (hasRoom ? 2 : 1);
      title = parts.slice(0, placeIndex).join(' ').trim();
      place = parts[placeIndex] ?? '';
      room = hasRoom ? parts.at(-1) ?? '' : '';
      unmapped.push(place);
    }
    if (!title || !place) continue;
    rows.push({ title, place, room, weekday, weeks, startTime, endTime, delivery });
  }
  const imported = coursesFromJson(rows, options, normalizeIsoDate(options.termStart));
  return { courses: imported.courses, unmapped: [...unmapped, ...imported.unmapped] };
}

function parseText(content: string, options: ScheduleFileOptions): { courses: ScheduleCourse[]; unmapped: string[] } {
  const csv = csvRecords(content);
  if (csv.length > 1 && csv.some((record) => findField(record, FIELD_NAMES.title) !== undefined)) {
    return coursesFromJson(csv, options, normalizeIsoDate(options.termStart));
  }
  const normalized = content.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ');
  const parsed = parseScheduleText(normalized, { ...options, catalog: catalogForBuildings(options) });
  if ((!parsed.courses.length && options.buildings?.length) || (!parsed.courses.length && !parsed.unmapped.length)) {
    return parseCustomTextLines(normalized, options);
  }
  return { courses: parsed.courses, unmapped: parsed.unmapped };
}

export function parseScheduleFileContent(
  filename: string,
  content: string,
  options: ScheduleFileOptions,
): ScheduleParseResult {
  if (typeof filename !== 'string' || typeof content !== 'string') throw new Error('请选择有效的课表文件。');
  const extension = filename.split(/[\\/]/).at(-1)?.toLowerCase().split('.').at(-1) ?? '';
  if (!['csv', 'ics', 'txt', 'json'].includes(extension)) throw new Error('仅支持 CSV、ICS、TXT 与 JSON 课表文件。');
  if (!content.trim()) throw new Error('课表文件内容为空。');
  const termStart = normalizeIsoDate(options.termStart);
  const normalizedOptions: ScheduleFileOptions = { ...options, termStart };
  let imported: { courses: ScheduleCourse[]; unmapped: string[] };
  if (extension === 'json') {
    let json: unknown;
    try {
      json = JSON.parse(content.replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('JSON 课表格式无效，请检查文件内容。');
    }
    imported = coursesFromJson(json, normalizedOptions, termStart);
  } else if (extension === 'ics') {
    imported = parseIcs(content, normalizedOptions);
  } else if (extension === 'csv') {
    imported = parseCsv(content.replace(/^\uFEFF/, ''), normalizedOptions);
  } else {
    imported = parseText(content.replace(/^\uFEFF/, ''), normalizedOptions);
  }
  const normalizedCourses = imported.courses
    .filter(isScheduleCourse)
    .map((course) => normalizeImportedDates(course, termStart))
    .filter((course) => course.title.trim() && course.place.trim() && course.weekdays.length > 0
      && course.weekdays.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)
      && Number.isFinite(course.time) && Number.isFinite(course.end_time) && course.end_time > course.time);
  const mapped = normalizeMappedBuildings(
    normalizedCourses,
    imported.unmapped,
    buildingsFromOptions(options.buildings),
    Boolean(options.allowUnmapped),
  );
  return { courses: mapped.courses, conflicts: detectScheduleConflicts(mapped.courses), unmapped: mapped.unmapped };
}

function finalizeScheduleCourses(
  rawCourses: ScheduleCourse[],
  rawUnmapped: string[],
  termStart: string,
  options: ScheduleFileOptions,
): ScheduleParseResult {
  const normalizedCourses = rawCourses
    .filter(isScheduleCourse)
    .map((course) => normalizeImportedDates(course, termStart))
    .filter((course) => course.title.trim() && course.place.trim() && course.weekdays.length > 0
      && course.weekdays.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)
      && Number.isFinite(course.time) && Number.isFinite(course.end_time) && course.end_time > course.time);
  const mapped = normalizeMappedBuildings(
    normalizedCourses,
    rawUnmapped,
    buildingsFromOptions(options.buildings),
    Boolean(options.allowUnmapped),
  );
  return {
    courses: mapped.courses,
    conflicts: detectScheduleConflicts(mapped.courses),
    unmapped: mapped.unmapped,
  };
}

export function parseScheduleXlsxBytes(
  filename: string,
  bytes: Uint8Array,
  options: ScheduleFileOptions,
): ScheduleParseResult {
  if (typeof filename !== 'string' || !(bytes instanceof Uint8Array)) {
    throw new Error('请选择有效的课表文件。');
  }
  const extension = filename.split(/[\\/]/).at(-1)?.toLowerCase().split('.').at(-1) ?? '';
  if (extension !== 'xlsx') throw new Error('仅支持 XLSX 课表文件。');
  if (bytes.length === 0) throw new Error('课表文件内容为空。');

  const csv = convertXlsxBytesToCsvText(bytes);
  if (!csv.trim()) throw new Error('XLSX 文件中没有可读取的课表数据。');
  const termStart = normalizeIsoDate(options.termStart);
  const normalizedOptions: ScheduleFileOptions = { ...options, termStart };
  const parsed = parseCsv(csv, normalizedOptions);
  return finalizeScheduleCourses(parsed.courses, parsed.unmapped, termStart, normalizedOptions);
}

export type ScheduleBytesParseResult = ScheduleParseResult & {
  detectedFormat: 'xlsx' | 'ics' | 'json' | 'csv' | 'txt';
  displayName: string;
  extractedText?: string;
};

type ScheduleFileKind = 'xlsx' | 'json' | 'ics' | 'csv' | 'text';

export type ScheduleFileForAi = {
  filename: string;
  bytes: Uint8Array;
  extractedText: string;
  kind: ScheduleFileKind;
};

const MAX_AI_TEXT_LENGTH = 24_000;

function limitScheduleFileText(text: string) {
  const truncated = text.length > MAX_AI_TEXT_LENGTH;
  return { text: truncated ? text.slice(0, MAX_AI_TEXT_LENGTH).replace(/[\uD800-\uDBFF]$/, '') : text, truncated };
}

export function isXlsxZipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4
    && bytes[0] === 0x50
    && bytes[1] === 0x4b
    && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
    && (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08);
}

function safeDecodeFilename(filename: string): string {
  const base = filename.split(/[\\/]/).at(-1) || filename || 'schedule';
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

function sniffTextFormat(filename: string, text: string): 'ics' | 'json' | 'csv' | 'txt' {
  const lower = filename.toLowerCase();
  const dotExt = lower.includes('.') ? lower.split('.').at(-1) ?? '' : '';
  if (dotExt === 'ics' || dotExt === 'json' || dotExt === 'csv' || dotExt === 'txt') {
    return dotExt;
  }
  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  if (/BEGIN:VCALENDAR/i.test(trimmed)) return 'ics';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      // Fall through to csv/txt sniffing.
    }
  }
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? '';
  if (/[,;\t]/.test(firstLine) && /课程|星期|节次|开始节|周次|周数|老师|教师|title|course|weekday|start/i.test(firstLine)) {
    return 'csv';
  }
  return 'txt';
}

function decodeScheduleFileText(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'function') return decodeUtf8(bytes);
  const text = new TextDecoder('utf-8').decode(bytes);
  const replacementCount = (text.match(/\uFFFD/g) ?? []).length;
  if (replacementCount >= 2) {
    try {
      const gbkText = new TextDecoder('gb18030').decode(bytes);
      if ((gbkText.match(/\uFFFD/g) ?? []).length < replacementCount) return gbkText;
    } catch {
      // Runtime without gb18030 support keeps the UTF-8 result.
    }
  }
  return text;
}

export function extractScheduleFileTextForAi(filename: string, bytes: Uint8Array): {
  kind: ScheduleFileKind;
  text: string;
  truncated: boolean;
} {
  const displayName = safeDecodeFilename(filename);
  if (isXlsxZipBytes(bytes) || displayName.toLowerCase().endsWith('.xlsx')) {
    let text = '';
    for (const line of extractXlsxWorksheetLines(bytes)) {
      text += (text ? '\n' : '') + line;
      if (text.length > MAX_AI_TEXT_LENGTH) break;
    }
    return { kind: 'xlsx', ...limitScheduleFileText(text) };
  }
  const text = decodeScheduleFileText(bytes);
  const format = sniffTextFormat(displayName, text);
  return { kind: format === 'txt' ? 'text' : format, ...limitScheduleFileText(text) };
}

export function parseScheduleTextAuto(
  filename: string,
  text: string,
  options: ScheduleFileOptions,
): ScheduleBytesParseResult {
  if (!text.trim()) throw new Error('课表文件内容为空。');
  const displayName = safeDecodeFilename(filename);
  const termStart = normalizeIsoDate(options.termStart);
  const normalizedOptions: ScheduleFileOptions = { ...options, termStart };
  const detectedFormat = sniffTextFormat(displayName, text);
  try {
    const parsed = parseScheduleFileContent(`schedule.${detectedFormat}`, text, normalizedOptions);
    return {
      ...parsed,
      detectedFormat,
      displayName,
      ...(parsed.courses.length === 0 ? { extractedText: text.slice(0, 24_000) } : {}),
    };
  } catch (error) {
    if (detectedFormat === 'csv' || detectedFormat === 'txt') {
      return {
        courses: [],
        conflicts: [],
        unmapped: [],
        detectedFormat,
        displayName,
        extractedText: text.slice(0, 24_000),
      };
    }
    throw error;
  }
}

export function parseScheduleFileBytes(
  filename: string,
  bytes: Uint8Array,
  options: ScheduleFileOptions,
): ScheduleBytesParseResult {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error('课表文件内容为空。');
  }
  const displayName = safeDecodeFilename(filename);
  const termStart = normalizeIsoDate(options.termStart);
  const normalizedOptions: ScheduleFileOptions = { ...options, termStart };

  if (isXlsxZipBytes(bytes) || displayName.toLowerCase().endsWith('.xlsx')) {
    const csv = convertXlsxBytesToCsvText(bytes);
    if (!csv.trim()) throw new Error('XLSX 文件中没有可读取的课表数据。');
    try {
      const parsed = parseCsv(csv, normalizedOptions);
      const finalized = finalizeScheduleCourses(parsed.courses, parsed.unmapped, termStart, normalizedOptions);
      return {
        ...finalized,
        detectedFormat: 'xlsx',
        displayName,
        ...(finalized.courses.length === 0 ? { extractedText: csv.slice(0, 24_000) } : {}),
      };
    } catch {
      return {
        courses: [],
        conflicts: [],
        unmapped: [],
        detectedFormat: 'xlsx',
        displayName,
        extractedText: csv.slice(0, 24_000),
      };
    }
  }

  return parseScheduleTextAuto(displayName, decodeScheduleFileText(bytes), normalizedOptions);
}

export async function parseScheduleFileForPreview<T extends ScheduleParseResult>(
  file: ScheduleFileForAi,
  options: ScheduleFileOptions,
  ai: { mode?: 'ai' | 'local'; isConfigured: () => Promise<boolean>; parse: (text: string) => Promise<T> },
) {
  const displayName = safeDecodeFilename(file.filename);
  const detectedFormat = file.kind === 'text' ? 'txt' : file.kind;
  const readLocal = () => parseScheduleFileBytes(file.filename, file.bytes, options);
  let json: ScheduleBytesParseResult | undefined;
  if (file.kind === 'json' && ai.mode === undefined) {
    try { json = readLocal(); } catch { /* Try AI for unrecognized JSON. */ }
  }
  const parseLocal = (): ScheduleBytesParseResult => {
    try {
      return json ?? readLocal();
    } catch (error) {
      if (!file.extractedText.trim()) throw error;
      if (file.kind !== 'xlsx') {
        const parsed = parseScheduleTextAuto('schedule.txt', decodeScheduleFileText(file.bytes), options);
        return { ...parsed, detectedFormat, displayName };
      }
      return { courses: [], conflicts: [], unmapped: [], detectedFormat, displayName, extractedText: file.extractedText };
    }
  };
  let fallbackReason: string | undefined;
  if (ai.mode !== 'local' && !json?.courses.length && file.extractedText.trim()) {
    try {
      if (await ai.isConfigured()) {
        const parsed = await ai.parse(file.extractedText);
        if (parsed.courses.length) return { ...parsed, displayName, detectedFormat, parserMode: 'ai' as const };
        fallbackReason = 'AI 解析未成功，已自动回退本地解析';
      } else if (ai.mode === 'ai') {
        fallbackReason = '尚未配置 AI 接口，已使用本地解析';
      }
    } catch {
      fallbackReason = 'AI 解析未成功，已自动回退本地解析';
    }
  }
  return { ...parseLocal(), parserMode: 'local' as const, fallbackReason };
}

export function createManualCourse(input: ManualCourseInput): ScheduleCourse {
  const title = input.title.trim();
  const place = input.place.trim();
  const weekday = input.weekday;
  const start = parseTime(input.startTime);
  const end = parseTime(input.endTime);
  const validFrom = normalizeIsoDate(input.validFrom, '');
  const validTo = normalizeIsoDate(input.validTo, '');
  if (!title) throw new Error('请输入课程名称。');
  if (!place) throw new Error('请输入或选择上课地点。');
  if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) throw new Error('上课星期应为 1 至 7。');
  if (start === null || end === null || end <= start) throw new Error('请填写有效且晚于开始时间的课程时间。');
  if (!validFrom || !validTo || validTo < validFrom) throw new Error('请填写有效且不早于开始日期的课程有效期。');
  const delivery = input.delivery ?? (/线上|网课|在线|腾讯会议|钉钉/i.test(place) ? 'online' : 'offline');
  if (delivery !== 'online' && delivery !== 'offline') throw new Error('课程授课方式无效。');
  return {
    id: `manual:${encodeURIComponent(title)}|${weekday}|${start}`,
    weekdays: [weekday], valid_from: validFrom, valid_to: validTo,
    time: start, end_time: end, place, ...(input.room?.trim() ? { room: input.room.trim() } : {}),
    title, delivery, source: 'manual',
  };
}

export function upsertManualCourseInCatalog(
  catalog: readonly ScheduleCourse[],
  course: ScheduleCourse,
): ScheduleCourse[] {
  if (course.source !== 'manual') throw new Error('仅支持添加或更新手动课程。');
  const identity = `${course.title.trim().toLocaleLowerCase()}|${course.weekdays.join(',')}|${course.time}`;
  const index = catalog.findIndex((existing) => (course.id !== undefined && existing.id === course.id)
    || `${existing.title.trim().toLocaleLowerCase()}|${existing.weekdays.join(',')}|${existing.time}` === identity);
  const next = [...catalog];
  if (index === -1) next.push({ ...course, weekdays: [...course.weekdays] });
  else next[index] = { ...course, id: catalog[index].id ?? course.id, weekdays: [...course.weekdays] };
  return next;
}
