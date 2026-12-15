import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createManualCourse,
  extractScheduleFileTextForAi,
  isXlsxZipBytes,
  normalizeScheduleCoursesWithBuildings,
  parseScheduleFileBytes,
  parseScheduleFileContent,
  parseScheduleFileForPreview,
  parseScheduleTextAuto,
  upsertManualCourseInCatalog,
} from './schedule-file.ts';
import { normalizeLlmScheduleCourses, parseWeeks } from './schedule-intelligence.ts';
import { DEFAULT_CAMPUS_PROFILES_V2 } from './campus-v2.ts';

function campusPeriodsTuple() {
  return DEFAULT_CAMPUS_PROFILES_V2[0].periodSchedule.periods.map((p) => {
    const [sh, sm] = p.startTime.split(':').map(Number);
    const [eh, em] = p.endTime.split(':').map(Number);
    return [sh * 60 + sm, eh * 60 + em];
  });
}

const options = {
  termStart: '2026-09-07',
  catalog: [{ place: '李四光楼', weekdays: [1], valid_from: '2026-09-07', valid_to: '2027-01-01', time: 480 }],
};

const fileForPreview = (filename, content) => {
  const bytes = new TextEncoder().encode(content);
  const { text: extractedText, kind, truncated } = extractScheduleFileTextForAi(filename, bytes);
  return { filename, bytes, extractedText, kind, truncated };
};

test('classifies text files and truncates AI input without splitting surrogate pairs', () => {
  for (const [ext, kind] of [['json', 'json'], ['csv', 'csv'], ['ics', 'ics'], ['txt', 'text'], ['custom', 'text']]) {
    assert.deepEqual(extractScheduleFileTextForAi(`schedule.${ext}`, new TextEncoder().encode('高等数学')),
      { kind, text: '高等数学', truncated: false });
  }
  const long = '字'.repeat(23999) + '📘额外内容';
  const result = extractScheduleFileTextForAi('schedule.txt', new TextEncoder().encode(long));
  assert.equal(result.text, long.slice(0, 23999));
  assert.equal(result.truncated, true);
});

test('file previews prefer AI and reuse the bytes for explicit local parsing', async () => {
  const file = fileForPreview('school.csv', '课程名称,开始节,结束节,周次,星期,地点\n高等数学,1,2,1-2,1,李四光楼');
  const local = parseScheduleFileBytes(file.filename, file.bytes, options);
  let calls = 0;
  const ai = { isConfigured: async () => true, parse: async text => {
    calls += 1;
    assert.equal(text, file.extractedText);
    return { ...local, courses: local.courses.map(course => ({ ...course, title: 'AI Mathematics' })) };
  } };
  const parsed = await parseScheduleFileForPreview(file, options, ai);
  assert.equal(parsed.parserMode, 'ai');
  assert.equal(parsed.courses[0].title, 'AI Mathematics');
  const reparsed = await parseScheduleFileForPreview(file, options, { ...ai, mode: 'local' });
  assert.equal(reparsed.parserMode, 'local');
  assert.deepEqual(reparsed.courses, local.courses);
  assert.equal(calls, 1);
});

test('uses local previews for structured JSON, unavailable AI, timeout and empty AI results', async () => {
  const json = fileForPreview('schedule.json', '[{"title":"数学","weekday":1,"startPeriod":1,"endPeriod":2,"weeks":"1-2","place":"李四光楼"}]');
  const text = fileForPreview('schedule.txt', '第1-2周 周一 08:00-09:40 高等数学 李四光楼');
  let configChecks = 0;
  const isConfigured = async () => { configChecks += 1; return true; };
  const timeout = async () => { throw new Error('timeout'); };
  const structured = await parseScheduleFileForPreview(json, options, { isConfigured, parse: timeout });
  assert.equal(structured.parserMode, 'local');
  assert.equal(structured.courses.length, 1);
  assert.equal(configChecks, 0);
  const offline = await parseScheduleFileForPreview(text, options, { isConfigured: async () => false, parse: timeout });
  assert.equal(offline.parserMode, 'local');
  assert.equal(offline.fallbackReason, undefined);
  for (const parse of [timeout, async () => ({ courses: [], unmapped: [], conflicts: [] })]) {
    const fallback = await parseScheduleFileForPreview(text, options, { isConfigured, parse });
    assert.equal(fallback.parserMode, 'local');
    assert.equal(fallback.courses.length, 1);
    assert.match(fallback.fallbackReason, /自动回退本地解析/);
  }
  const forced = await parseScheduleFileForPreview(json, options, { mode: 'ai', isConfigured, parse: async () => structured });
  assert.equal(forced.parserMode, 'ai');
});

test('parses the legacy Chinese CSV format and retains its discrete-week behavior', () => {
  const parsed = parseScheduleFileContent(
    '吉林大学课表.csv',
    '课程名称,开始节,结束节,周次,星期,地点,教室号\n高等数学,1,2,"3-6,8,10,12",1,李四光楼,302',
    { ...options, templateId: 'jlu_standard' },
  );
  assert.equal(parsed.courses.length, 4);
  assert.equal(parsed.courses[0].valid_from, '2026-09-21');
  assert.equal(parsed.courses[0].valid_to, '2026-10-12');
  assert.equal(parsed.courses[0].room, '302');
  assert.deepEqual(parsed.unmapped, []);
});

test('parses quoted cells, English headers and explicit clock ranges', () => {
  const parsed = parseScheduleFileContent(
    'timetable.csv',
    'courseName,weekday,time,weekRange,location,room\n"Math, II",Tuesday,08:00-09:40,1-2,"South Hall",204',
    { ...options, buildings: [{ id: 'south', name: '南楼', aliases: ['South Hall'] }] },
  );
  assert.equal(parsed.courses.length, 1);
  assert.equal(parsed.courses[0].title, 'Math, II');
  assert.equal(parsed.courses[0].weekdays[0], 2);
  assert.equal(parsed.courses[0].time, 480);
  assert.equal(parsed.courses[0].end_time, 580);
  assert.equal(parsed.courses[0].place, '南楼');
  assert.equal(parsed.courses[0].room, '204');
});

test('parses the legacy ICS event into a single-day course', () => {
  const parsed = parseScheduleFileContent(
    'schedule.ics',
    'BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20260908T080000\nDTEND:20260908T094000\nSUMMARY:地质实验\nLOCATION:李四光楼\nEND:VEVENT\nEND:VCALENDAR',
    options,
  );
  assert.equal(parsed.courses.length, 1);
  assert.deepEqual(parsed.courses[0].weekdays, [2]);
  assert.equal(parsed.courses[0].valid_from, '2026-09-08');
  assert.equal(parsed.courses[0].valid_to, '2026-09-08');
});

test('parses ICS date properties with TZID parameters', () => {
  const parsed = parseScheduleFileContent(
    'schedule.ics',
    'BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;TZID=Asia/Shanghai:20260908T080000\nDTEND;TZID=Asia/Shanghai:20260908T094000\nSUMMARY:地质实验\nLOCATION:李四光楼\nEND:VEVENT\nEND:VCALENDAR',
    options,
  );
  assert.equal(parsed.courses.length, 1);
  assert.equal(parsed.courses[0].time, 480);
  assert.equal(parsed.courses[0].end_time, 580);
});

test('parses ICS folded text and maps buildings strictly when a campus list is supplied', () => {
  const parsed = parseScheduleFileContent(
    'schedule.ics',
    'BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20260908T080000\nDTEND:20260908T094000\nSUMMARY:Advanced mathematics\nLOCATION:South Hall\\, Room 204\nEND:VEVENT\nEND:VCALENDAR',
    { ...options, buildings: [{ name: '南楼', aliases: ['South Hall'] }] },
  );
  assert.equal(parsed.courses.length, 1);
  assert.equal(parsed.courses[0].place, '南楼');
  assert.deepEqual(parsed.unmapped, []);
});

test('parses weekly TXT and retains the existing room-alias parser', () => {
  const parsed = parseScheduleFileContent(
    'schedule.txt',
    '第3-6周 周一 08:00-09:40 高等数学 李四光楼',
    options,
  );
  assert.equal(parsed.courses.length, 1);
  assert.equal(parsed.courses[0].title, '高等数学');
  assert.equal(parsed.courses[0].valid_from, '2026-09-21');
  assert.equal(parsed.courses[0].valid_to, '2026-10-12');
});

test('parses TXT against custom campus buildings and reports unknown locations', () => {
  const parsed = parseScheduleFileContent(
    'custom.txt',
    '第1-2周 星期二 10:00-11:00 物理实验 南楼 302\n第3周 星期三 13:00-14:00 化学实验 北楼 101',
    { ...options, buildings: [{ name: '南楼', aliases: ['South Hall'] }] },
  );
  assert.equal(parsed.courses.length, 1);
  assert.equal(parsed.courses[0].place, '南楼');
  assert.equal(parsed.courses[0].title, '物理实验');
  assert.deepEqual(parsed.unmapped, ['北楼']);
});

test('parses a JSON array of existing ScheduleCourse records and normalizes dates', () => {
  const parsed = parseScheduleFileContent(
    'catalog.json',
    JSON.stringify([{ id: 'c-1', weekdays: [1], valid_from: '2026-02-31', valid_to: '2026-10-12', time: 480, end_time: 540, place: '李四光楼', title: '代数', delivery: 'offline', source: 'imported' }]),
    options,
  );
  assert.equal(parsed.courses.length, 1);
  assert.equal(parsed.courses[0].id, 'c-1');
  assert.equal(parsed.courses[0].source, 'imported');
  assert.equal(parsed.courses[0].valid_from, '2026-09-07');
});

test('parses wrapped JSON courses using period aliases and English weekday names', () => {
  const parsed = parseScheduleFileContent(
    'catalog.json',
    JSON.stringify({ data: { courseList: [{ courseName: 'Physics', weekDay: 'Wed', startSection: 3, endSection: 4, weeks: '1-4', classroom: 'South Hall', room: '305' }] } }),
    { ...options, buildings: [{ id: 'south', name: '南楼', aliases: ['South Hall'] }] },
  );
  assert.equal(parsed.courses.length, 1);
  assert.deepEqual(parsed.courses[0].weekdays, [3]);
  assert.equal(parsed.courses[0].time, 600);
  assert.equal(parsed.courses[0].end_time, 695);
  assert.equal(parsed.courses[0].place, '南楼');
  assert.equal(parsed.courses[0].room, '305');
});

test('parses WakeUp-style startNode/step records and filters alternating weeks', () => {
  const parsed = parseScheduleFileContent(
    'wakeup.json',
    JSON.stringify({ courses: [{ name: 'Biology', day: 5, startNode: 1, step: 2, weeks: '1-8 单周', building: 'South Hall' }] }),
    { ...options, buildings: [{ name: '南楼', aliases: ['South Hall'] }] },
  );
  assert.equal(parsed.courses.length, 4);
  assert.equal(parsed.courses[0].time, 480);
  assert.equal(parsed.courses[0].end_time, 575);
  assert.equal(parsed.courses[0].valid_from, '2026-09-11');
  assert.equal(parsed.courses.at(-1).valid_to, '2026-10-23');
  assert.equal(parsed.courses.length, 4);
});

test('joins WakeUp course-name arrays to course-period records and expands every week', () => {
  const parsed = parseScheduleFileContent(
    'wakeup.json',
    JSON.stringify({
      courseNames: ['Geology', 'English'],
      courseData: [
        { courseIndex: 0, day: 1, startNode: 1, step: 2, weeks: '1-2', building: '李四光楼' },
        { courseIndex: 1, day: 2, startNode: 3, step: 1, weeks: 'every', building: '李四光楼' },
      ],
    }),
    options,
  );
  assert.equal(parsed.courses.length, 2);
  assert.equal(parsed.courses[0].title, 'Geology');
  assert.equal(parsed.courses[1].title, 'English');
  assert.equal(parsed.courses[1].valid_from, '2026-09-08');
  assert.equal(parsed.courses[1].valid_to, '2026-12-15');
});

test('splits weekday arrays into weekly courses and does not interpret Sunday as Monday', () => {
  const parsed = parseScheduleFileContent(
    'courses.json',
    JSON.stringify({ courses: [{ title: 'Seminar', weekdays: [1, 7], startTime: '10:00', endTime: '11:00', validFrom: '2026-09-07', validTo: '2026-09-30', place: '李四光楼' }] }),
    options,
  );
  assert.equal(parsed.courses.length, 2);
  assert.deepEqual(parsed.courses.map((course) => course.weekdays[0]), [1, 7]);
  assert.equal(parsed.courses[1].valid_from, '2026-09-13');
  assert.equal(parsed.courses[1].valid_to, '2026-09-27');
});

test('keeps online classes unmapped to buildings and reports unknown offline locations', () => {
  const parsed = parseScheduleFileContent(
    'courses.json',
    JSON.stringify({ courses: [
      { title: 'Remote seminar', weekday: 1, startTime: '10:00', endTime: '11:00', validFrom: '2026-09-07', validTo: '2026-10-01', delivery: 'online' },
      { title: 'Lab', weekday: 2, startTime: '10:00', endTime: '11:00', validFrom: '2026-09-07', validTo: '2026-10-01', place: 'Unknown Building' },
    ] }),
    { ...options, buildings: ['李四光楼'] },
  );
  assert.equal(parsed.courses.length, 1);
  assert.equal(parsed.courses[0].delivery, 'online');
  assert.deepEqual(parsed.unmapped, ['Unknown Building']);
});

test('detects overlapping offline classes after importing the catalog', () => {
  const parsed = parseScheduleFileContent(
    'courses.json',
    JSON.stringify({ courses: [
      { title: 'A', weekday: 1, startTime: '10:00', endTime: '11:00', validFrom: '2026-09-07', validTo: '2026-10-01', place: '李四光楼' },
      { title: 'B', weekday: 1, startTime: '10:30', endTime: '11:30', validFrom: '2026-09-07', validTo: '2026-10-01', place: '李四光楼' },
    ] }),
    options,
  );
  assert.equal(parsed.conflicts.length, 1);
  assert.deepEqual(parsed.conflicts[0].map((course) => course.title), ['A', 'B']);
});

test('creates a validated normalized manual course', () => {
  const course = createManualCourse({
    title: '  Linear Algebra ', place: '李四光楼', room: ' 302 ', weekday: 3,
    startTime: '08:00', endTime: '09:40', validFrom: '2026/09/07', validTo: '2026.12.28',
  });
  assert.equal(course.title, 'Linear Algebra');
  assert.equal(course.room, '302');
  assert.equal(course.time, 480);
  assert.equal(course.end_time, 580);
  assert.equal(course.valid_from, '2026-09-07');
  assert.equal(course.delivery, 'offline');
  assert.equal(course.source, 'manual');
});

test('rejects invalid course dates, weekdays, times and empty names', () => {
  const base = { title: 'Course', place: 'A', weekday: 1, startTime: '08:00', endTime: '09:00', validFrom: '2026-09-07', validTo: '2026-09-14' };
  for (const input of [
    { ...base, title: ' ' },
    { ...base, weekday: 8 },
    { ...base, endTime: '08:00' },
    { ...base, validFrom: '2026-02-31' },
    { ...base, validTo: '2026-09-06' },
  ]) assert.throws(() => createManualCourse(input));
});

test('upserts matching manual courses and preserves unrelated catalog rows and IDs', () => {
  const first = createManualCourse({ title: 'Math', place: 'North Hall', weekday: 1, startTime: '08:00', endTime: '09:00', validFrom: '2026-09-07', validTo: '2026-12-01' });
  const second = createManualCourse({ title: 'Math', place: 'South Hall', weekday: 1, startTime: '08:00', endTime: '09:30', validFrom: '2026-09-07', validTo: '2026-12-01' });
  const unrelated = { ...first, id: 'imported', source: 'csv', title: 'Other' };
  const updated = upsertManualCourseInCatalog([unrelated, first], second);
  assert.equal(updated.length, 2);
  assert.equal(updated[0].id, 'imported');
  assert.equal(updated[1].place, 'South Hall');
  assert.equal(updated[1].id, first.id);
  const imported = { ...first, id: 'source-course', source: 'json' };
  const replaced = upsertManualCourseInCatalog([imported], second);
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].id, 'source-course');
  assert.equal(replaced[0].source, 'manual');
  const edited = upsertManualCourseInCatalog([first], { ...first, time: 540, end_time: 600 });
  assert.equal(edited.length, 1);
  assert.equal(edited[0].time, 540);
  assert.throws(() => upsertManualCourseInCatalog([], { ...first, source: 'csv' }));
});

test('reports unsupported filenames, empty content and malformed JSON', () => {
  assert.throws(() => parseScheduleFileContent('schedule.xlsx', 'book', options), /仅支持/);
  assert.throws(() => parseScheduleFileContent('empty.txt', '  ', options), /为空/);
  assert.throws(() => parseScheduleFileContent('broken.json', '{', options), /JSON/);
});

test('allowUnmapped retains courses in buildings not yet present in active campus graph', () => {
  const parsed = parseScheduleFileContent(
    'jlu.csv',
    '课程名称,开始节,结束节,周次,星期,地点,教室号\n构造地质学,1,2,1-8周,1,计算机楼,B201',
    { ...options, templateId: 'jlu_standard', buildings: ['李四光楼'], allowUnmapped: true },
  );
  assert.equal(parsed.courses.length, 1);
  assert.equal(parsed.courses[0].place, '计算机楼');
  assert.deepEqual(parsed.unmapped, ['计算机楼']);
});

test('parseScheduleFileBytes & parseScheduleTextAuto sniff Android SAF extensionless URIs', () => {
  const csv = '课程名称,开始节,结束节,周次,星期,地点,教室号\n软件工程,3,4,1-16周,2,东荣大厦,404';
  const bytes = new TextEncoder().encode(csv);
  const parsed = parseScheduleFileBytes('msf%3A1000012345', bytes, {
    ...options,
    templateId: 'jlu_standard',
    buildings: ['李四光楼'],
    allowUnmapped: true,
  });
  assert.equal(parsed.detectedFormat, 'csv');
  assert.equal(parsed.displayName, 'msf:1000012345');
  assert.equal(parsed.courses.length, 1);
  assert.equal(parsed.courses[0].title, '软件工程');
  assert.equal(parsed.courses[0].place, '东荣大厦');

  const jsonParsed = parseScheduleTextAuto('document%3A998', JSON.stringify([
    { title: 'AI 导论', weekday: 4, startTime: '14:00', endTime: '15:40', weeks: '1-12', place: '逸夫楼' },
  ]), { ...options, buildings: ['李四光楼'], allowUnmapped: true });
  assert.equal(jsonParsed.detectedFormat, 'json');
  assert.equal(jsonParsed.courses.length, 1);

  const unrecognized = parseScheduleTextAuto('msf%3A777', '周一\t周二\n高等数学(1-16周) 逸夫201', {
    ...options,
    allowUnmapped: true,
  });
  assert.equal(unrecognized.courses.length, 0);
  assert.ok(unrecognized.extractedText?.includes('高等数学'));
  assert.equal(isXlsxZipBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14])), true);
  assert.equal(isXlsxZipBytes(bytes), false);
});

test('parses WakeUp/JLU Chinese CSV with 周数, 老师, 开始节数/结束节数, room suffix extraction and real lunch-break periods', () => {
  const csv = [
    '课程名称,星期,开始节数,结束节数,老师,地点,周数',
    '数据结构,1,5,6,张明,李四光教学楼202,"1-5周(单),6-8周"',
    '"计算机\n网络",3,9,10,李华,三教五阶,2-4周(双)',
  ].join('\n');
  const periods = campusPeriodsTuple();
  const parsed = parseScheduleFileContent('wakeup.csv', csv, {
    termStart: '2026-08-31',
    periods,
    buildings: [
      { id: 'lisiguang', name: '李四光教学楼', aliases: ['李四光楼', '李四光'] },
      { id: 'sanjiao', name: '第三教学楼', aliases: ['三教'] },
    ],
    allowUnmapped: true,
  });

  const ds = parsed.courses.filter((c) => c.title === '数据结构');
  // 1-5(单) => 1,3,5; 6-8 => 6,7,8 => runs: [1], [3], [5-8] => 3 intervals
  assert.equal(ds.length, 3);
  assert.equal(ds[0].time, 13 * 60 + 30); // 13:30 from the updated default period schedule
  assert.equal(ds[0].end_time, 15 * 60 + 10); // 15:10
  assert.equal(ds[0].place, '李四光教学楼');
  assert.equal(ds[0].room, '202');
  assert.equal(ds[0].teacher, '张明');
  assert.equal(ds[0].start_period, 5);
  assert.equal(ds[0].end_period, 6);
  assert.equal(ds[0].weeks_text, '1-5周(单),6-8周');
  assert.equal(ds[0].valid_from, '2026-08-31'); // week 1 Mon
  assert.equal(ds[1].valid_from, '2026-09-14'); // week 3 Mon
  assert.equal(ds[2].valid_from, '2026-09-28'); // week 5 Mon
  assert.equal(ds[2].valid_to, '2026-10-19');   // week 8 Mon

  const net = parsed.courses.filter((c) => c.title.includes('计算机'));
  // 2-4(双) => weeks 2, 4 => 2 intervals
  assert.equal(net.length, 2);
  assert.equal(net[0].time, 18 * 60 + 30); // 18:30
  assert.equal(net[0].end_time, 20 * 60 + 5); // 20:05
  assert.equal(net[0].place, '第三教学楼');
  assert.equal(net[0].room, '五阶');
  assert.equal(net[0].teacher, '李华');
  assert.equal(net[0].start_period, 9);
  assert.equal(net[0].end_period, 10);
});

test('parseWeeks strips nested period tags and isolates per-segment odd/even parity', () => {
  assert.deepEqual(parseWeeks('1-4周(单),5-6周[1-2节]'), [1, 3, 5, 6]);
  assert.deepEqual(parseWeeks('2-6周(双)[第3-4节]'), [2, 4, 6]);
  assert.deepEqual(parseWeeks('1-4,6-8周(单)'), [1, 3, 7]);
});

test('AI LLM schedule normalization maps periods, preserves teacher/weeksText and splits room suffix from building', () => {
  const periods = campusPeriodsTuple();
  const normalized = normalizeLlmScheduleCourses([
    {
      title: '操作系统',
      teacher: '王教授',
      weekday: 2,
      startPeriod: 5,
      endPeriod: 6,
      startTime: '11:20', // stale LLM clock should be overridden by startPeriod/endPeriod + periodTable
      endTime: '12:55',
      timeSource: 'periodSchedule',
      building: '李四光教学楼202',
      weeksText: '1-16周',
    },
  ], '2026-08-31', periods);

  const mapped = normalizeScheduleCoursesWithBuildings(
    normalized,
    [],
    [{ id: 'lisiguang', name: '李四光教学楼', aliases: ['李四光楼'] }],
    true,
  );
  assert.equal(mapped.courses.length, 1);
  assert.equal(mapped.courses[0].time, 13 * 60 + 30);
  assert.equal(mapped.courses[0].end_time, 15 * 60 + 10);
  assert.equal(mapped.courses[0].place, '李四光教学楼');
  assert.equal(mapped.courses[0].room, '202');
  assert.equal(mapped.courses[0].teacher, '王教授');
  assert.equal(mapped.courses[0].weeks_text, '1-16周');
  assert.equal(mapped.courses[0].start_period, 5);
  assert.equal(mapped.courses[0].end_period, 6);
});

test('real JLU CSV cleans room prefix artifacts, isolates lab buildings and excludes online courses from unmapped', () => {
  const csv = [
    '课程,教师,地点,星期,开始节,结束节,周次',
    '人工智能引论C,金龙海,前卫-李四光楼-310（地学优先）,2,3,4,3-15',
    '数学实验Ⅰ,宋玉梅,前卫-李四光实验楼-348,1,5,6,8-13',
    '形势与政策,刘姝,前卫-敬信教学楼-E区107,7,3,4,10-12',
    '地质学基础B,范建军,地质学基础实验室139,6,3,4,8-13',
    '形势与政策,李静,线上教学-前卫,6,1,2,13',
    '形势与政策,吕慧燕,线上教学前卫,6,1,2,14',
  ].join('\n');
  const parsed = parseScheduleFileContent('real_jlu.csv', csv, {
    termStart: '2026-08-31',
    periods: campusPeriodsTuple(),
    buildings: DEFAULT_CAMPUS_PROFILES_V2[0].nodes,
    allowUnmapped: true,
  });

  const ai = parsed.courses.find((c) => c.title === '人工智能引论C');
  assert.equal(ai?.place, '李四光教学楼');
  assert.equal(ai?.room, '310（地学优先）');

  const mathLab = parsed.courses.find((c) => c.title === '数学实验Ⅰ');
  assert.equal(mathLab?.place, '李四光实验楼');
  assert.equal(mathLab?.room, '348');

  const jingxin = parsed.courses.find((c) => c.title === '形势与政策' && c.teacher === '刘姝');
  assert.equal(jingxin?.place, '敬信教学楼');
  assert.equal(jingxin?.room, 'E区107');

  const geoLab = parsed.courses.find((c) => c.title === '地质学基础B');
  assert.equal(geoLab?.place, '地质学基础实验室');
  assert.equal(geoLab?.room, '139');

  const onlineCourses = parsed.courses.filter((c) => c.delivery === 'online');
  assert.equal(onlineCourses.length, 2);
  assert.equal(onlineCourses.every((c) => c.place === '线上课堂'), true);

  assert.deepEqual(parsed.unmapped.sort(), ['地质学基础实验室', '敬信教学楼', '李四光实验楼'].sort());
});
