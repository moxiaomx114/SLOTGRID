import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { constants as zlibConstants, deflateRawSync } from 'node:zlib';

import { convertXlsxBytesToCsvText, extractRowsFromXlsxBytes } from './xlsx-schedule.ts';
import { extractScheduleFileTextForAi } from './schedule-file.ts';
import { smoothJustExpiredBlocks } from './slots-v2.ts';

test('commit helper shifts a just-expired first block without changing its duration and rejects overlaps', () => {
  const first = { id: 'first', startMin: 595, endMin: 625 };
  const next = { id: 'next', startMin: 640, endMin: 670 };
  const shifted = smoothJustExpiredBlocks([first, next], 600);
  assert.deepEqual(shifted.blocks, [{ ...first, startMin: 600, endMin: 630 }, next]);
  assert.equal(shifted.skippedPast, 0);
  const collision = smoothJustExpiredBlocks([first, next], 600, [{ startMin: 620, endMin: 630 }]);
  assert.deepEqual(collision.blocks, [next]);
  assert.equal(collision.skippedPast, 1);
});

function zip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content, method = 0, strategy, level] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const contentBytes = Buffer.from(content, 'utf8');
    const compressionOptions = {
      ...(strategy === undefined ? {} : { strategy }),
      ...(level === undefined ? {} : { level }),
    };
    const compressed = method === 8
      ? deflateRawSync(contentBytes, compressionOptions)
      : contentBytes;
    const crc = crc32(contentBytes);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(contentBytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    localParts.push(local, compressed);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(contentBytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, end]));
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const sharedStrings = '<s:sst xmlns:s="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><s:si><s:t>Course &amp; lab</s:t></s:si><s:si><s:r><s:t>08:00</s:t></s:r><s:r><s:t>-09:00</s:t></s:r></s:si></s:sst>';
const sheet = '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="C1" t="inlineStr"><x:is><x:t>Room, 204</x:t></x:is></x:c><x:c r="AA1"><x:v>12</x:v></x:c></x:row><x:row r="3"><x:c r="B3" t="s"><x:v>1</x:v></x:c></x:row></x:sheetData></x:worksheet>';

function workbookWith(sheetXml = sheet, stringsXml = sharedStrings, method = 8, strategy, level) {
  return zip([
    ['xl/sharedStrings.xml', stringsXml, 0],
    ['xl/worksheets/sheet1.xml', sheetXml, method, strategy, level],
  ]);
}

test('reads namespaced shared, inline and numeric cells using full cell references', () => {
  const rows = extractRowsFromXlsxBytes(workbookWith());
  assert.deepEqual(rows, [
    ['Course & lab', '', 'Room, 204', ...Array(23).fill(''), '12'],
    Array(27).fill(''),
    ['', '08:00-09:00', ...Array(25).fill('')],
  ]);
});

test('extracts every named worksheet with sparse coordinates and merged ranges', () => {
  const workbook = zip([
    ['xl/workbook.xml', '<workbook><sheets><sheet name="节次 &amp; 星期" r:id="rId4"/><sheet name="课程" r:id="rId2"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId2" Target="/xl/worksheets/sheet1.xml" Type="test/worksheet"/><Relationship Id="rId4" Target="worksheets/sheet2.xml" Type="test/worksheet"/></Relationships>'],
    ['xl/sharedStrings.xml', sharedStrings],
    ['xl/worksheets/sheet1.xml', sheet],
    ['xl/worksheets/sheet2.xml', '<worksheet><sheetData><row r="1"><c r="A1"/><c r="B1" t="inlineStr"><is><t>星期一</t></is></c><c r="C1"/><c r="ZF524288"><v>3</v></c></row></sheetData><mergeCells><mergeCell ref="B1:D1"/></mergeCells></worksheet>'],
  ]);
  const result = extractScheduleFileTextForAi('schedule.xlsx', workbook);
  assert.equal(result.kind, 'xlsx');
  assert.equal(result.truncated, false);
  assert.match(result.text, /^### Sheet: 节次 & 星期\n.*B1:D1\n1\tB:星期一\n524288\tZF:3\n\n### Sheet: 课程\n1\tA:Course & lab\tC:Room, 204\tAA:12\n3\tB:08:00-09:00$/);
});

test('bounds the worksheet text sent for AI parsing', () => {
  const workbook = workbookWith(`<worksheet><sheetData><row r="1"><c r="B1" t="inlineStr"><is><t>${'实验课'.repeat(9000)}</t></is></c></row></sheetData></worksheet>`);
  const result = extractScheduleFileTextForAi('schedule.xlsx', workbook);
  assert.equal(result.text.length, 24_000);
  assert.equal(result.truncated, true);
  assert.match(result.text, /^### Sheet: sheet1\n1\tB:实验课/);
});

test('serializes cells to escaped CSV and reads stored ZIP entries', () => {
  const workbook = workbookWith(sheet.replace('AA1', 'D1').replace('B3', 'B2'), sharedStrings, 0);
  assert.equal(convertXlsxBytesToCsvText(workbook), 'Course & lab,,"Room, 204",12\r\n,08:00-09:00,,');
});

test('inflates fixed-Huffman DEFLATE blocks', () => {
  assert.deepEqual(extractRowsFromXlsxBytes(workbookWith(sheet, sharedStrings, 8, zlibConstants.Z_FIXED))[0][0], 'Course & lab');
});

test('inflates dynamic-Huffman DEFLATE blocks', () => {
  const repeated = 'Repeated Course Name '.repeat(500);
  const sheetXml = `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>${repeated}</x:t></x:is></x:c></x:row></x:sheetData></x:worksheet>`;
  const compressed = deflateRawSync(Buffer.from(sheetXml, 'utf8'));
  assert.equal((compressed[0] >>> 1) & 3, 2);
  assert.equal(extractRowsFromXlsxBytes(workbookWith(sheetXml, '', 8))[0][0], repeated);
});

test('inflates a large stored DEFLATE block without dropping bytes', () => {
  const longValue = 'x'.repeat(70_000);
  const sheetXml = `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>${longValue}</x:t></x:is></x:c></x:row></x:sheetData></x:worksheet>`;
  const compressed = deflateRawSync(Buffer.from(sheetXml, 'utf8'), { level: 0 });
  assert.equal((compressed[0] >>> 1) & 3, 0);
  assert.equal(extractRowsFromXlsxBytes(workbookWith(sheetXml, '', 8, undefined, 0))[0][0].length, longValue.length);
});

test('passes XLSX rows through the schedule parser with normal CSV headers', () => {
  const xlsx = zip([
    ['xl/worksheets/sheet1.xml', '<w:worksheet xmlns:w="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><w:sheetData><w:row r="1"><w:c r="A1" t="inlineStr"><w:is><w:t>课程名称</w:t></w:is></w:c><w:c r="B1" t="inlineStr"><w:is><w:t>开始节</w:t></w:is></w:c><w:c r="C1" t="inlineStr"><w:is><w:t>结束节</w:t></w:is></w:c><w:c r="D1" t="inlineStr"><w:is><w:t>星期</w:t></w:is></w:c><w:c r="E1" t="inlineStr"><w:is><w:t>地点</w:t></w:is></w:c><w:c r="F1" t="inlineStr"><w:is><w:t>教室号</w:t></w:is></w:c><w:c r="G1" t="inlineStr"><w:is><w:t>上课时间</w:t></w:is></w:c><w:c r="H1" t="inlineStr"><w:is><w:t>周次</w:t></w:is></w:c></w:row><w:row r="2"><w:c r="A2" t="inlineStr"><w:is><w:t>高等数学</w:t></w:is></w:c><w:c r="B2"><w:v>1</w:v></w:c><w:c r="C2"><w:v>2</w:v></w:c><w:c r="D2"><w:v>2</w:v></w:c><w:c r="E2" t="inlineStr"><w:is><w:t>South Hall</w:t></w:is></w:c><w:c r="F2"><w:v>204</w:v></w:c><w:c r="G2" t="inlineStr"><w:is><w:t>08:00-09:40</w:t></w:is></w:c><w:c r="H2" t="inlineStr"><w:is><w:t>1-2</w:t></w:is></w:c></w:row></w:sheetData></w:worksheet>', 8],
  ]);
  return import('./schedule-file.ts').then(({ parseScheduleXlsxBytes }) => {
  const parsed = parseScheduleXlsxBytes('schedule.xlsx', xlsx, {
    termStart: '2026-09-07',
    catalog: [{ place: 'South Hall', weekdays: [2], valid_from: '2026-09-07', valid_to: '2027-01-01', time: 480 }],
  });
  assert.equal(parsed.courses.length, 1);
  assert.equal(parsed.courses[0].title, '高等数学');
  assert.equal(parsed.courses[0].room, '204');
  });
});

const { courseKeyOf, applyDayOverridesToCourses, computeDayGapsV2,
  computeGapFreeSegments, placeEventBlockInGap, removeScheduledBlock,
  insertEmergencyAndBumpBlocks, trimGapsForCurrentTime, normalizeRestRulesLunchV2,
  findMatchingGapV2 } = await import('./slots-v2.ts');
const { createCustomCampusProfileV2, DEFAULT_CAMPUS_PROFILES_V2 } = await import('./campus-v2.ts');
const { DEFAULT_MOBILITY_PROFILES } = await import('./contracts.ts');

function emptyDayGaps(restRules) {
  return computeDayGapsV2([], '2026-09-07', [], DEFAULT_CAMPUS_PROFILES_V2[0], DEFAULT_MOBILITY_PROFILES[0], {
    bufferMin: 0,
    minGapThresholdMin: 0,
    restRules,
  });
}

const makeCourse = (patch = {}) => ({
  id: 'course-1',
  weekdays: [1],
  valid_from: '2026-09-01',
  valid_to: '2026-12-31',
  time: 540,
  end_time: 600,
  place: 'Hall A',
  room: '101',
  title: 'Math',
  delivery: 'offline',
  ...patch,
});

const makeEvent = (patch = {}) => ({
  id: 'event-1',
  title: 'Read',
  category: 'habit',
  durationMin: 90,
  priority: 'MID',
  nodeId: null,
  placeName: '',
  deadlineText: null,
  deadlineIso: null,
  credential: { kind: 'plain', code: null, note: '' },
  completed: false,
  createdAt: '2026-09-07T08:00:00.000Z',
  updatedAt: '2026-09-07T08:00:00.000Z',
  ...patch,
});

const makeBlock = (patch = {}) => ({
  id: 'block-1',
  eventId: 'event-old',
  date: '2026-09-07',
  gapId: 'gap-1',
  startMin: 570,
  endMin: 600,
  partIndex: 1,
  partTotal: 1,
  status: 'placed',
  updatedAt: '2026-09-07T08:00:00.000Z',
  ...patch,
});

test('builds a stable course key and applies only matching date overrides', () => {
  const course = makeCourse({ weekdays: [3, 1, 3] });
  const courseKey = courseKeyOf(course);
  assert.equal(courseKey, 'Math|1|540');
  const result = applyDayOverridesToCourses([course], '2026-09-07', [
    { id: 'cancel', date: '2026-09-07', courseKey, kind: 'cancel', updatedAt: '' },
    { id: 'wrong-day', date: '2026-09-08', courseKey, kind: 'room_change', newPlace: 'Hall B', updatedAt: '' },
  ]);
  assert.equal(result.length, 0);
  const changed = applyDayOverridesToCourses([course], '2026-09-07', [
    { id: 'room', date: '2026-09-07', courseKey, kind: 'room_change', newPlace: 'Hall B', newRoom: '204', updatedAt: '' },
  ]);
  assert.equal(changed[0].place, 'Hall B');
  assert.equal(changed[0].room, '204');
  const online = applyDayOverridesToCourses([course], '2026-09-07', [
    { id: 'online', date: '2026-09-07', courseKey, kind: 'online', updatedAt: '' },
  ]);
  assert.equal(online[0].delivery, 'online');
});

test('creates daily gaps with class travel, buffer, and rest-window flags', () => {
  const courses = [
    makeCourse({ title: 'First', time: 540, end_time: 600, place: 'Hall A' }),
    makeCourse({ id: 'course-2', title: 'Second', time: 660, end_time: 720, place: 'Hall B' }),
  ];
  const campus = {
    id: 'test', school: 'Test', name: 'Test', short: 'T', defaultStartNodeId: 'a', defaultGoalNodeId: 'b',
    nodes: [
      { id: 'a', name: 'Hall A', code: 'A', kind: 'teaching', x: 0, y: 0, w: 1, d: 1, h: 1, open: '', peakQueue: '', aliases: [] },
      { id: 'b', name: 'Hall B', code: 'B', kind: 'teaching', x: 1, y: 0, w: 1, d: 1, h: 1, open: '', peakQueue: '', aliases: [] },
    ],
    edges: [{ id: 'ab', from: 'a', to: 'b', walkMin: 12, attr: 'normal', label: '' }],
    periodSchedule: { id: 'p', name: 'p', periods: [{ startTime: '09:00', endTime: '12:00' }] },
    updatedAt: '',
  };
  const gaps = computeDayGapsV2(courses, '2026-09-07', [], campus,
    { id: 'walk', name: 'Walk', short: 'WALK', speedKmh: 4.8, ratio: 1, overheadMin: 0, allowStairs: true },
    { bufferMin: 5, minGapThresholdMin: 25, restRules: {
      pressure: 'balanced', lunchStart: '12:00', lunchEnd: '13:00', quietStart: '22:00', quietEnd: '07:00', maxConsecutiveBlocks: 4,
    } });
  const between = gaps.find((gap) => gap.fromPlace === 'Hall A' && gap.toPlace === 'Hall B');
  assert.ok(between);
  assert.equal(between.travelMin, 12);
  assert.equal(between.bufferMin, 5);
  assert.equal(between.usableMin, 43);
  assert.equal(gaps.some((gap) => gap.hitsLunch), true);
  assert.equal(gaps.some((gap) => gap.hitsQuietHours), false);
});

test('keeps a 17:30–18:20 gap usable when either course building is not mapped', () => {
  const courses = [
    makeCourse({ title: 'First', time: 990, end_time: 1050, place: '李四光教学楼' }),
    makeCourse({ id: 'course-2', title: 'Second', time: 1100, end_time: 1160, place: '第三教学楼' }),
  ];
  const campus = { ...DEFAULT_CAMPUS_PROFILES_V2[0], nodes: [], edges: [] };
  const gaps = computeDayGapsV2(courses, '2026-09-07', [], campus, DEFAULT_MOBILITY_PROFILES[0], {
    bufferMin: 0,
    minGapThresholdMin: 0,
    restRules: { pressure: 'balanced', lunchStart: '12:00', lunchEnd: '12:00', quietStart: '22:00', quietEnd: '22:00', maxConsecutiveBlocks: 4 },
  });
  const gap = gaps.find((item) => item.fromPlace === '李四光教学楼');
  assert.ok(gap);
  assert.deepEqual([gap.startMin, gap.endMin, gap.usableMin], [1050, 1100, 50]);
  const placed = { ...makeBlock(), startMin: 1050, endMin: 1080, source: 'manual' };
  assert.equal(findMatchingGapV2(gaps, placed, []), gap);
});

test('uses the default minimum threshold and returns a full empty-day window', () => {
  const campus = { id: 'empty', school: '', name: '', short: '', defaultStartNodeId: '', defaultGoalNodeId: '', nodes: [], edges: [],
    periodSchedule: { id: '', name: '', periods: [] }, updatedAt: '' };
  const gaps = computeDayGapsV2([], '2026-09-07', [], campus,
    { id: 'walk', name: '', short: '', speedKmh: 4.8, ratio: 1, overheadMin: 0, allowStairs: true },
    { bufferMin: 0, restRules: { pressure: 'balanced', lunchStart: '12:00', lunchEnd: '12:00', quietStart: '22:00', quietEnd: '22:00', maxConsecutiveBlocks: 4 } });
  assert.equal(gaps.length, 1);
  assert.deepEqual([gaps[0].startMin, gaps[0].endMin, gaps[0].usableMin], [480, 1320, 840]);
});

test('normalizes a legacy 12:00 to 01:00 lunch and keeps the afternoon and evening available', () => {
  const normalized = normalizeRestRulesLunchV2({
    pressure: 'balanced', lunchStart: '12:00', lunchEnd: '01:00', quietStart: '23:00', quietEnd: '06:30', maxConsecutiveBlocks: 3,
  });
  assert.deepEqual([normalized.lunchStart, normalized.lunchEnd], ['12:00', '13:00']);

  const gaps = emptyDayGaps(normalized);
  assert.deepEqual(gaps.map(({ startMin, endMin }) => [startMin, endMin]), [[480, 720], [780, 1380]]);
});

test('ignores lunch intervals that remain invalid or exceed five hours after correction', () => {
  const restRules = {
    pressure: 'balanced', lunchStart: '12:00', lunchEnd: '06:59', quietStart: '23:00', quietEnd: '06:30', maxConsecutiveBlocks: 3,
  };
  assert.deepEqual(emptyDayGaps(restRules).map(({ startMin, endMin }) => [startMin, endMin]), [[480, 1380]]);
});

test('extends the empty-day window to the configured 23:00 quiet start', () => {
  const gaps = emptyDayGaps({
    pressure: 'balanced', lunchStart: '12:00', lunchEnd: '12:00', quietStart: '23:00', quietEnd: '06:30', maxConsecutiveBlocks: 3,
  });
  assert.deepEqual(gaps.map(({ startMin, endMin }) => [startMin, endMin]), [[480, 1380]]);
});

test('splits free segments around active scheduled blocks', () => {
  const gap = { id: 'gap-1', date: '2026-09-07', startMin: 540, endMin: 660 };
  assert.deepEqual(computeGapFreeSegments(gap, [makeBlock()]), [
    { startMin: 540, endMin: 570 },
    { startMin: 600, endMin: 660 },
  ]);
});

test('places an event across free segments while preserving block metadata', () => {
  const result = placeEventBlockInGap(makeEvent(),
    { id: 'gap-1', date: '2026-09-07', startMin: 540, endMin: 660 }, [makeBlock()],
    { preferredStartMin: 540, autoSplit: true, nowIso: '2026-09-07T09:00:00.000Z' });
  assert.equal(result.placedBlocks.reduce((sum, block) => sum + block.endMin - block.startMin, 0), 30);
  assert.deepEqual(result.placedBlocks.map((block) => [block.startMin, block.endMin]), [[540, 570]]);
  assert.deepEqual(result.placedBlocks.map((block) => [block.partIndex, block.partTotal]), [[1, 2]]);
  assert.equal(result.remainingMin, 60);
});

test('does not create an automatic split shorter than fifteen minutes', () => {
  const gap = { id: 'short', date: '2026-09-07', startMin: 540, endMin: 554, usableStartMin: 540, usableEndMin: 554 };
  const result = placeEventBlockInGap(makeEvent({ durationMin: 30 }), gap, [], { autoSplit: true });
  assert.deepEqual(result.placedBlocks, []);
  assert.equal(result.remainingMin, 30);
});

test('searches later free segments for a complete fit before splitting', () => {
  const result = placeEventBlockInGap(makeEvent({ durationMin: 60 }),
    { id: 'gap-1', date: '2026-09-07', startMin: 540, endMin: 660 },
    [makeBlock({ startMin: 550, endMin: 580 })], { preferredStartMin: 540, autoSplit: true });
  assert.deepEqual(result.placedBlocks.map((block) => [block.startMin, block.endMin, block.partIndex, block.partTotal]), [[580, 640, 1, 1]]);
  assert.equal(result.remainingMin, 0);
});

test('continues a split event as part two in a later gap', () => {
  const event = makeEvent({ durationMin: 30 });
  const first = placeEventBlockInGap(event,
    { id: 'gap-first', date: '2026-09-07', startMin: 540, endMin: 555 }, [], { autoSplit: true });
  assert.deepEqual(first.placedBlocks.map((block) => [block.partIndex, block.partTotal, block.endMin - block.startMin]), [[1, 2, 15]]);
  const second = placeEventBlockInGap(event,
    { id: 'gap-second', date: '2026-09-07', startMin: 600, endMin: 615 }, first.placedBlocks);
  assert.deepEqual(second.placedBlocks.map((block) => [block.partIndex, block.partTotal, block.endMin - block.startMin]), [[2, 2, 15]]);
  assert.equal(second.remainingMin, 0);
});

test('removes only the selected scheduled block', () => {
  const first = makeBlock();
  const second = makeBlock({ id: 'block-2', startMin: 610, endMin: 630 });
  assert.deepEqual(removeScheduledBlock([first, second], first.id), [second]);
});

test('bumps overlapping blocks during emergency while preserving every row', () => {
  const existing = makeBlock();
  const unrelated = makeBlock({ id: 'block-2', startMin: 620, endMin: 630 });
  const result = insertEmergencyAndBumpBlocks('2026-09-07', 570, 600, [existing, unrelated]);
  assert.equal(result.blocks.find((block) => block.id === existing.id).status, 'bumped');
  assert.equal(result.blocks.find((block) => block.id === unrelated.id).status, 'placed');
  assert.equal(result.blocks.some((block) => block.id === existing.id && block.startMin === existing.startMin), true);
  assert.deepEqual(result.bumpedIds, [existing.id]);
});

test('emergency bump filtering leaves other-campus blocks untouched', () => {
  const active = makeBlock({ campusId: 'campus-a' });
  const otherCampus = makeBlock({ id: 'block-campus-b', campusId: 'campus-b' });
  const result = insertEmergencyAndBumpBlocks('2026-09-07', 570, 600, [active, otherCampus], 'campus-a');
  assert.equal(result.blocks.find(block => block.id === active.id).status, 'bumped');
  assert.equal(result.blocks.find(block => block.id === otherCampus.id).status, 'placed');
  assert.deepEqual(result.bumpedIds, [active.id]);
});

test('trimGapsForCurrentTime filters past gaps on today and keeps future dates untouched', () => {
  const gaps = [
    { id: 'gap-2026-12-08-480-600', date: '2026-12-08', startMin: 480, endMin: 600, usableStartMin: 480, usableEndMin: 600, usableMin: 120, travelMin: 0, bufferMin: 0, fromPlace: '', toPlace: '', hitsLunch: false, hitsQuietHours: false },
    { id: 'gap-2026-12-08-780-960', date: '2026-12-08', startMin: 780, endMin: 960, usableStartMin: 780, usableEndMin: 960, usableMin: 180, travelMin: 0, bufferMin: 0, fromPlace: '', toPlace: '', hitsLunch: false, hitsQuietHours: false },
    { id: 'gap-2026-12-08-1020-1040', date: '2026-12-08', startMin: 1020, endMin: 1040, usableStartMin: 1020, usableEndMin: 1040, usableMin: 20, travelMin: 0, bufferMin: 0, fromPlace: '', toPlace: '', hitsLunch: false, hitsQuietHours: false },
  ];
  const trimmedToday = trimGapsForCurrentTime(gaps, '2026-12-08', '2026-12-08', 840, 25);
  assert.equal(trimmedToday.length, 1);
  assert.equal(trimmedToday[0].id, 'gap-2026-12-08-780-960');
  assert.equal(trimmedToday[0].usableStartMin, 840);
  assert.equal(trimmedToday[0].usableMin, 120);

  const untouchedFuture = trimGapsForCurrentTime(gaps, '2026-12-09', '2026-12-08', 840, 25);
  assert.equal(untouchedFuture.length, 3);
});

test('createCustomCampusProfileV2 creates a valid two-node campus with custom names', () => {
  const created = createCustomCampusProfileV2({
    school: '吉林大学',
    name: '南湖校区',
    short: 'JLU-NANHU',
    startName: '一公寓',
    goalName: '第一教学楼',
  });
  assert.ok(created.id.startsWith('campus-'));
  assert.equal(created.school, '吉林大学');
  assert.equal(created.name, '南湖校区');
  assert.equal(created.short, 'JLU-NANHU');
  assert.equal(created.nodes.length, 2);
  assert.equal(created.nodes[0].name, '一公寓');
  assert.equal(created.nodes[1].name, '第一教学楼');
  assert.equal(created.edges.length, 1);
});
