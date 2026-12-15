import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CAMPUS_PROFILES_V2 } from './campus-v2.ts';
import { DEFAULT_MOBILITY_PROFILES, MEMORY_GUARDRAILS } from './contracts.ts';
import {
  applyAcceptedEvolutionProposal,
  buildPlaceAliasProposal,
  clearL3Memories,
  computeTrimmedMean,
  filterValidCalibrationSamples,
  generateEvolutionProposalsFromSamples,
  removeL3Memory,
  summarizeEpisodicSamples,
  summarizeL3Budget,
  upsertL3Memory,
} from './evolution-v2.ts';
import { buildOfflineReminderPlan } from './reminders-v2.ts';
import { courseKeyOf } from './slots-v2.ts';
import { estimateEventLocally } from './planner-v2.ts';
import { speedToRatio } from './mobility-v2.ts';

test('accepted focus and custom speed proposals affect the next estimates', () => {
  const campus = DEFAULT_CAMPUS_PROFILES_V2.find(({ id }) => id === 'jlu_south');
  const custom = { ...DEFAULT_MOBILITY_PROFILES[0], id: 'custom', ratio: speedToRatio(7), speedKmh: 7, builtIn: false };
  const input = { campus, mobilityProfiles: [custom], l3Memories: [] };
  const samples = [1, 2, 3].map(id => ({
    id: String(id), kind: 'focus', campusId: campus.id, taskType: 'cycle', expectedMin: 40, actualMin: 50,
    mobilityId: null, fromNodeId: null, toNodeId: null, isIncident: false, isOutlier: false,
    recordedAt: '2026-12-08T09:00:00',
  }));
  const proposals = generateEvolutionProposalsFromSamples({ ...input, samples, existingProposals: [] });
  const focus = proposals.find(({ kind }) => kind === 'schedule_habit');
  assert.ok(focus, 'three valid focus samples should produce an estimator proposal');
  const applied = applyAcceptedEvolutionProposal(focus, input);
  assert.equal(applied.l3Memories[0].scope, 'ESTIMATOR');
  const baseline = estimateEventLocally('复习数学', campus);
  assert.equal(estimateEventLocally('复习数学', campus, new Date(), applied.l3Memories).durationMin, Math.round(baseline.durationMin * 1.25));
  const speed = { kind: 'speed_calibration', payloadJson: JSON.stringify({ mobilityId: custom.id, nextRatio: 0.649, nextSpeedKmh: 7.4 }) };
  const result = applyAcceptedEvolutionProposal(speed, applied).mobilityProfiles[0];
  assert.equal(result.speedKmh, 7.4);
  assert.equal(result.ratio, speedToRatio(7.4));
});

test('L3 atomic memory enforces same-topic overwrite, <=15 items, and <=350 total chars', () => {
  let list = [];
  list = upsertL3Memory(list, { scope: 'PLANNER', topicKey: 'lunch', text: '午休保留 12:00-13:00', updatedAt: '2026-12-07T01:00:00.000Z' });
  list = upsertL3Memory(list, { scope: 'PLANNER', topicKey: 'lunch', text: '午休保留 12:00-13:15 不排重脑力', updatedAt: '2026-12-07T02:00:00.000Z' });
  assert.equal(list.length, 1);
  assert.match(list[0].text, /13:15/);

  for (let i = 0; i < 20; i += 1) {
    list = upsertL3Memory(list, {
      scope: 'SUPERVISOR',
      topicKey: `topic-${i}`,
      text: `习惯条目${String(i).padStart(2, '0')}：控制单日排程强度留白`,
      updatedAt: `2026-12-07T03:${String(i).padStart(2, '0')}:00.000Z`,
    });
  }
  const budget = summarizeL3Budget(list);
  assert.ok(budget.count <= MEMORY_GUARDRAILS.L3_MAX_ITEMS);
  assert.ok(budget.chars <= MEMORY_GUARDRAILS.L3_MAX_TOTAL_CHARS);

  const afterRemove = removeL3Memory(list, list[0].id);
  assert.equal(afterRemove.length, list.length - 1);
  assert.deepEqual(clearL3Memories(), []);
});

test('L2 sample filter excludes incidents and >2.5x / <0.3x outliers, and trimmed mean drops extremes at >=5', () => {
  const samples = [
    { id: 's1', kind: 'travel', campusId: 'jlu_south', mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'cainiao', expectedMin: 5, actualMin: 4, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T04:00:00.000Z' },
    { id: 's2', kind: 'travel', campusId: 'jlu_south', mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'cainiao', expectedMin: 5, actualMin: 20, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T04:10:00.000Z' }, // 4.0x outlier
    { id: 's3', kind: 'travel', campusId: 'jlu_south', mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'cainiao', expectedMin: 5, actualMin: 1, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T04:20:00.000Z' }, // 0.2x outlier
    { id: 's4', kind: 'travel', campusId: 'jlu_south', mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'cainiao', expectedMin: 5, actualMin: 8, isIncident: true, isOutlier: false, recordedAt: '2026-12-07T04:30:00.000Z' }, // incident isolated
  ];
  const filtered = filterValidCalibrationSamples(samples);
  assert.equal(filtered.valid.length, 2);
  assert.equal(filtered.excludedIncidents, 1);
  assert.equal(filtered.excludedOutliers, 1);
  const fast = { ...samples[2], id: 'fast', actualMin: 1, isOutlier: false };
  const interrupted = { ...samples[0], id: 'interrupted', completionState: 'interrupted', isOutlier: false };
  const clean = filterValidCalibrationSamples([fast, interrupted]);
  assert.deepEqual(clean.valid.map(sample => sample.id), ['fast']);
  assert.equal(clean.excludedIncidents, 1);

  assert.equal(computeTrimmedMean([1, 4, 4, 4, 100]), 4);
  assert.equal(computeTrimmedMean([3, 4, 5]), 4);
});

test('4-loop evolution generates speed, peak-queue, schedule-habit, and alias proposals and applies only when accepted', () => {
  const campus = DEFAULT_CAMPUS_PROFILES_V2[0];
  const samples = [
    // 5 valid walk travel samples ~0.8x faster (with 2 extremes trimmed)
    { id: 't1', kind: 'travel', campusId: campus.id, mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'cainiao', expectedMin: 10, actualMin: 6, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T04:00:00.000Z' },
    { id: 't2', kind: 'travel', campusId: campus.id, mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'cainiao', expectedMin: 10, actualMin: 8, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T04:05:00.000Z' },
    { id: 't3', kind: 'travel', campusId: campus.id, mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'cainiao', expectedMin: 10, actualMin: 8, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T04:10:00.000Z' },
    { id: 't4', kind: 'travel', campusId: campus.id, mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'cainiao', expectedMin: 10, actualMin: 8, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T04:15:00.000Z' },
    { id: 't5', kind: 'travel', campusId: campus.id, mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'cainiao', expectedMin: 10, actualMin: 12, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T04:20:00.000Z' },
    // 3 lunch queue samples at cainiao averaging 12m
    { id: 'q1', kind: 'queue', campusId: campus.id, mobilityId: null, fromNodeId: null, toNodeId: 'cainiao', expectedMin: 6, actualMin: 12, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T12:15:00+08:00' },
    { id: 'q2', kind: 'queue', campusId: campus.id, mobilityId: null, fromNodeId: null, toNodeId: 'cainiao', expectedMin: 6, actualMin: 11, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T12:25:00+08:00' },
    { id: 'q3', kind: 'queue', campusId: campus.id, mobilityId: null, fromNodeId: null, toNodeId: 'cainiao', expectedMin: 6, actualMin: 13, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T12:35:00+08:00' },
    // 3 lazy negotiation samples
    { id: 'n1', kind: 'negotiate', campusId: campus.id, mobilityId: null, fromNodeId: null, toNodeId: null, expectedMin: 100, actualMin: 50, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T13:00:00+08:00' },
    { id: 'n2', kind: 'negotiate', campusId: campus.id, mobilityId: null, fromNodeId: null, toNodeId: null, expectedMin: 100, actualMin: 55, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T14:00:00+08:00' },
    { id: 'n3', kind: 'negotiate', campusId: campus.id, mobilityId: null, fromNodeId: null, toNodeId: null, expectedMin: 100, actualMin: 50, isIncident: false, isOutlier: false, recordedAt: '2026-12-07T15:00:00+08:00' },
  ];

  const proposals = generateEvolutionProposalsFromSamples({
    campus,
    mobilityProfiles: DEFAULT_MOBILITY_PROFILES,
    samples,
    existingProposals: [],
  });
  assert.ok(proposals.some((p) => p.kind === 'speed_calibration'));
  assert.ok(proposals.some((p) => p.kind === 'peak_queue'));
  assert.ok(proposals.some((p) => p.kind === 'schedule_habit'));

  const aliasProposal = buildPlaceAliasProposal(campus, 'lisiguang', '四光教');
  assert.ok(aliasProposal);

  let state = { campus, mobilityProfiles: [...DEFAULT_MOBILITY_PROFILES], l3Memories: [] };
  for (const proposal of [...proposals, aliasProposal]) {
    state = applyAcceptedEvolutionProposal(proposal, state);
  }
  const updatedWalk = state.mobilityProfiles.find((m) => m.id === 'walk');
  assert.ok(updatedWalk && updatedWalk.speedKmh > 4.8);
  const updatedCainiao = state.campus.nodes.find((n) => n.id === 'cainiao');
  assert.equal(updatedCainiao?.queueBuckets?.lunch, 12);
  const updatedLsg = state.campus.nodes.find((n) => n.id === 'lisiguang');
  assert.ok(updatedLsg?.aliases.includes('四光教'));
  assert.equal(state.l3Memories.length, 1);
  assert.equal(state.l3Memories[0].scope, 'PLANNER');
});

test('offline reminder plan schedules class departure, skips cancelled override, and schedules hard DDL warnings', () => {
  const campus = DEFAULT_CAMPUS_PROFILES_V2[0];
  const walk = DEFAULT_MOBILITY_PROFILES[0];
  const nowDate = new Date(2026, 11, 7, 10, 0, 0); // Monday 2026-12-07 10:00 local
  const mathCourse = {
    title: '数据结构与算法',
    weekdays: [1],
    valid_from: '2026-09-01',
    valid_to: '2026-12-31',
    time: 14 * 60,
    end_time: 15 * 60 + 40,
    place: '李四光教学楼',
    delivery: 'offline',
  };
  const cancelledCourse = {
    title: '大学英语',
    weekdays: [1],
    valid_from: '2026-09-01',
    valid_to: '2026-12-31',
    time: 16 * 60,
    end_time: 17 * 60 + 40,
    place: '中心图书馆',
    delivery: 'offline',
  };
  const overrides = [
    { id: 'ov-1', date: '2026-12-07', courseKey: courseKeyOf(cancelledCourse), kind: 'cancel', updatedAt: nowDate.toISOString() },
  ];
  const ddlDeadline = new Date(2026, 11, 7, 23, 0, 0).toISOString();
  const events = [
    {
      id: 'ev-ddl',
      title: '高数期中真题卷',
      category: 'ddl',
      durationMin: 60,
      priority: 'HIGH',
      nodeId: 'lib',
      placeName: '中心图书馆',
      deadlineText: '今晚 23:00',
      deadlineIso: ddlDeadline,
      credential: { kind: 'plain', code: null, note: '' },
      completed: false,
      createdAt: nowDate.toISOString(),
      updatedAt: nowDate.toISOString(),
    },
  ];

  const reminders = buildOfflineReminderPlan({
    courses: [mathCourse, cancelledCourse],
    dayOverrides: overrides,
    events,
    activeTripExec: null,
    campus,
    mobility: walk,
    bufferMin: 10,
    nowDate,
    leadMinutes: 5,
  });

  assert.ok(reminders.some((r) => r.kind === 'depart_before_class' && r.targetId === courseKeyOf(mathCourse)));
  assert.ok(!reminders.some((r) => r.targetId === courseKeyOf(cancelledCourse)));
  assert.equal(reminders.filter((r) => r.kind === 'hard_ddl').length, 2);
});

test('summarizeEpisodicSamples scopes counts by campus and breaks down valid, incident, outlier, and kinds', () => {
  const samples = [
    { id: 'a1', kind: 'travel', campusId: 'jlu_south', mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'lib', expectedMin: 8, actualMin: 9, isIncident: false, isOutlier: false, recordedAt: '2026-12-08T08:00:00.000Z' },
    { id: 'a2', kind: 'handle', campusId: 'jlu_south', mobilityId: null, fromNodeId: null, toNodeId: 'cainiao', expectedMin: 5, actualMin: 6, isIncident: true, isOutlier: false, recordedAt: '2026-12-08T09:00:00.000Z' },
    { id: 'a3', kind: 'travel', campusId: 'jlu_south', mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'lib', expectedMin: 8, actualMin: 40, isIncident: false, isOutlier: false, recordedAt: '2026-12-08T10:00:00.000Z' },
    { id: 'a4', kind: 'negotiate', campusId: 'jlu_south', mobilityId: null, fromNodeId: null, toNodeId: null, expectedMin: 60, actualMin: 40, isIncident: false, isOutlier: false, recordedAt: '2026-12-08T11:00:00.000Z' },
    { id: 'a5', kind: 'focus', campusId: 'jlu_south', mobilityId: 'walk', fromNodeId: null, toNodeId: null, expectedMin: 30, actualMin: 30, isIncident: false, isOutlier: false, recordedAt: '2026-12-08T11:30:00.000Z' },
    { id: 'b1', kind: 'queue', campusId: 'thu_main', mobilityId: null, fromNodeId: null, toNodeId: 'canteen', expectedMin: 5, actualMin: 8, isIncident: false, isOutlier: false, recordedAt: '2026-12-08T12:00:00.000Z' },
  ];
  const jlu = summarizeEpisodicSamples(samples, 'jlu_south');
  assert.equal(jlu.totalCount, 6);
  assert.equal(jlu.campusTotal, 5);
  assert.equal(jlu.campusValid, 3);
  assert.equal(jlu.excludedIncidents, 1);
  assert.equal(jlu.excludedOutliers, 1);
  assert.deepEqual(jlu.byKind, { travel: 2, handle: 1, queue: 0, negotiate: 1, focus: 1 });
  assert.equal(jlu.recent[0].id, 'a5');

  const thu = summarizeEpisodicSamples(samples, 'thu_main');
  assert.equal(thu.totalCount, 6);
  assert.equal(thu.campusTotal, 1);
  assert.equal(thu.byKind.queue, 1);
});

test('focus samples count in L2 details without affecting travel calibration', () => {
  const samples = [
    { id: 'travel', kind: 'travel', campusId: 'jlu_south', mobilityId: 'walk', fromNodeId: 'dorm', toNodeId: 'lib', expectedMin: 10, actualMin: 10, isIncident: false, isOutlier: false, recordedAt: '2026-12-08T08:00:00.000Z' },
    { id: 'focus', kind: 'focus', campusId: 'jlu_south', mobilityId: 'walk', fromNodeId: null, toNodeId: null, expectedMin: 10, actualMin: 100, isIncident: false, isOutlier: false, recordedAt: '2026-12-08T09:00:00.000Z' },
  ];
  assert.equal(summarizeEpisodicSamples(samples, 'jlu_south').byKind.focus, 1);
  assert.equal(filterValidCalibrationSamples(samples).valid.filter((sample) => sample.kind === 'travel').length, 1);
});
