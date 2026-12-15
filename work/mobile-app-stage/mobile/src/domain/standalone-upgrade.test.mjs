import test from 'node:test';
import assert from 'node:assert/strict';

import { campusPresets, getCampusPreset } from './campus-presets.ts';
import { plan } from './planner.ts';
import { applyMobilityEdges, parseNoticeText, suggestBikeRecovery } from './mobility-and-inbox.ts';
import {
  analyzeWeeklyWindows,
  detectRoomSwitchAlerts,
  parseScheduleText,
  planLongTaskChunks,
} from './schedule-intelligence.ts';

test('ships three campus presets and a connected 12-node JLU network', () => {
  assert.equal(campusPresets.length, 3);
  const jlu = getCampusPreset('real_jlu_qianwei');
  assert.equal(jlu.places.length, 12);
  assert.equal(jlu.edges.length, 20);
  const visited = new Set([jlu.places[0]]);
  while (true) {
    const size = visited.size;
    for (const [from, to] of jlu.edges) {
      if (visited.has(from)) visited.add(to);
      if (visited.has(to)) visited.add(from);
    }
    if (visited.size === size) break;
  }
  assert.equal(visited.size, 12);
});

test('parses JLU CSV discrete weeks and online course rows without false conflicts', () => {
  const parsed = parseScheduleText('课程名称,开始节,结束节,周次,星期,地点\n高等数学,1,2,"3-6,8,10,12",1,李四光楼\n线上讲座,3,4,3-6,1,在线', {
    catalog: getCampusPreset('real_jlu_qianwei').schedule,
    templateId: 'jlu_standard',
    termStart: '2026-09-07',
  });
  assert.equal(parsed.courses.length, 5);
  assert.equal(parsed.courses[0].valid_from, '2026-09-21');
  assert.equal(parsed.courses[0].valid_to, '2026-10-12');
  assert.ok(parsed.courses.some((course) => course.delivery === 'online'));
  assert.equal(parsed.conflicts.length, 0);
  assert.equal(parsed.unmapped.length, 0);
});

test('parses an ICS single-day event as a single-day course', () => {
  const parsed = parseScheduleText('BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20260908T080000\nDTEND:20260908T094000\nSUMMARY:地质实验\nLOCATION:李四光实验楼\nEND:VEVENT\nEND:VCALENDAR', {
    catalog: getCampusPreset('real_jlu_qianwei').schedule,
    templateId: 'jlu_standard',
    termStart: '2026-09-07',
  });
  assert.equal(parsed.courses.length, 1);
  assert.equal(parsed.courses[0].valid_from, '2026-09-08');
  assert.equal(parsed.courses[0].valid_to, '2026-09-08');
  assert.equal(parsed.conflicts.length, 0);
  assert.equal(parsed.unmapped.length, 0);
});

test('computes four window levels and allocates long tasks without overlap', () => {
  const catalog = [
    { weekdays: [1], valid_from: '2026-09-07', valid_to: '2026-09-07', time: 480, end_time: 580, place: '李四光楼', title: 'A' },
    { weekdays: [1], valid_from: '2026-09-07', valid_to: '2026-09-07', time: 720, end_time: 820, place: '第三教学楼', title: 'B' },
  ];
  const windows = analyzeWeeklyWindows(catalog, { referenceDate: '2026-09-07', buffer: 10, mobility: 'walk', edges: [['李四光楼', '第三教学楼', 8]] });
  assert.ok(windows.some((window) => ['red', 'yellow', 'green', 'blue'].includes(window.level)));
  const chunks = planLongTaskChunks(windows, [{ id: 'report', label: '报告', minutes: 90 }], []);
  assert.equal(chunks.reduce((sum, chunk) => sum + chunk.minutes, 0), 90);
  assert.ok(chunks.every((chunk, index) => index === 0 || chunks[index - 1].end <= chunk.start));
});

test('applies walk, bike and snow adjustments while preserving short bike legs', () => {
  const edges = [['A', 'B', 2], ['B', 'C', 10]];
  assert.deepEqual(applyMobilityEdges(edges, 'walk'), edges);
  assert.deepEqual(applyMobilityEdges(edges, 'bike'), [['A', 'B', 2], ['B', 'C', 5]]);
  assert.deepEqual(applyMobilityEdges(edges, 'snow'), [['A', 'B', 3], ['B', 'C', 14]]);
});

test('offers a deterministic bike recovery when walking cannot reach class on time', () => {
  const snapshot = { start: 'A', goal: 'C', now: 0, deadline: 15, class_time: 25, buffer: 10, edges: [['A', 'B', 10], ['B', 'C', 10]], tasks: [] };
  const walkResult = plan(snapshot);
  const recovery = suggestBikeRecovery(snapshot, walkResult, 'walk');
  assert.equal(walkResult.status, 'handoff');
  assert.equal(recovery.suggested, true);
  assert.equal(recovery.result?.arrival, 10);
});

test('parses parcel codes and aligns notices to the parcel station', () => {
  const parsed = parseNoticeText('菜鸟驿站通知：您的取件码 3-2-1452，请尽快领取', ['南苑菜鸟驿站', '李四光楼']);
  assert.equal(parsed.code, '3-2-1452');
  assert.equal(parsed.place, '南苑菜鸟驿站');
});

test('detects a room switch in the next occurrence and supports room aliases', () => {
  const parsed = parseScheduleText('第3周 周一 08:00-09:40 高等数学 李四光楼\n第4周 周一 08:00-09:40 高等数学 第三教学楼', {
    catalog: getCampusPreset('real_jlu_qianwei').schedule,
    templateId: 'jlu_standard',
    termStart: '2026-09-07',
  });
  const alerts = detectRoomSwitchAlerts(parsed.courses, '2026-09-21');
  assert.ok(alerts.some((alert) => alert.from === '李四光楼' && alert.to === '第三教学楼'));
});

