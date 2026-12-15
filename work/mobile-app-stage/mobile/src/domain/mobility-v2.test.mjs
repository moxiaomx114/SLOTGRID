import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveNodeQueueMinutes, withCampusQueueBuckets } from './mobility-v2.ts';

test('station queue buckets use arrival time and preserve zero and missing fallbacks', () => {
  const station = { queueBuckets: { normal: 0, lunch: 14, evening: 9 } };
  assert.deepEqual([679, 680, 820, 821, 1020, 1170, 1171].map((min) => resolveNodeQueueMinutes(station, min, 3)),
    [0, 14, 14, 0, 9, 9, 0]);
  assert.equal(resolveNodeQueueMinutes(undefined, 720, 3), 3);
});

test('queue buckets change the audited arrival estimate at the station', async () => {
  const { plan, audit } = await import('./planner.ts');
  const campus = { nodes: [{ id: 'b', name: 'B', code: 'B', aliases: [], queueBuckets: { normal: 1, lunch: 14, evening: 9 } }] };
  const snapshot = withCampusQueueBuckets({
    start: 'A', goal: 'C', now: 675, deadline: 1000, edges: [['A', 'B', 5], ['B', 'C', 5]],
    tasks: [{ id: 'stop', place: 'B', label: '办事', required: true, priority: 1, opens: 0, closes: 1440, service: 3, queue: 0 }],
  }, campus);
  const lunch = plan(snapshot);
  const normal = plan({ ...snapshot, now: 674 });
  assert.deepEqual(audit(snapshot, lunch), []);
  assert.equal(lunch.stops[0].begin - lunch.stops[0].arrival, 14);
  assert.equal(normal.stops[0].begin - normal.stops[0].arrival, 1);
});

import {
  DEFAULT_CAMPUS_PROFILES_V2, computeShortestPathV2, resolveCampusV2ToPlannerEdges,
  setEdgeAttr,
} from './campus-v2.ts';
import {
  MEMORY_GUARDRAILS, DEFAULT_MOBILITY_PROFILES,
} from './contracts.ts';
import { plan } from './planner.ts';
import {
  speedToRatio, ratioToSpeed, classifyEpisodicOutlier, createCustomMobilityProfile,
  upsertMobilityProfile, removeMobilityProfile, suggestFastestMobilityRecovery,
  advanceTwoBeatTrip, buildIncidentRecoveryOptions,
} from './mobility-v2.ts';

const campus = DEFAULT_CAMPUS_PROFILES_V2[2];
const byId = id => DEFAULT_MOBILITY_PROFILES.find(profile => profile.id === id);
const localIso = (hour, minute, second = 0) => new Date(2026, 11, 7, hour, minute, second).toISOString();

test('speed ratios round-trip against walking speed and reject invalid values', () => {
  assert.equal(speedToRatio(4.8), 1);
  assert.equal(speedToRatio(9.6), 0.5);
  assert.equal(ratioToSpeed(1), 4.8);
  assert.equal(ratioToSpeed(0.5), 9.6);
  assert.throws(() => speedToRatio(0));
  assert.throws(() => speedToRatio(Infinity));
  assert.throws(() => ratioToSpeed(0));
  assert.throws(() => ratioToSpeed(NaN));
});

test('guardrails flag only extreme slowdowns and retain the high cutoff', () => {
  assert.equal(classifyEpisodicOutlier(10, 25), false);
  assert.equal(classifyEpisodicOutlier(10, 25.01), true);
  assert.equal(classifyEpisodicOutlier(10, 3), false);
  assert.equal(classifyEpisodicOutlier(10, 2.99), false);
  assert.equal(classifyEpisodicOutlier(10, 0), false);
  assert.equal(MEMORY_GUARDRAILS.OUTLIER_HIGH_RATIO, 2.5);
  assert.equal(MEMORY_GUARDRAILS.OUTLIER_LOW_RATIO, 0.3);
});

test('custom mobility supports speed- or ratio-based creation and coherent edits', () => {
  const custom = createCustomMobilityProfile({ id: 'scooter', name: '滑板车', short: 'SCOOT', speedKmh: 12, overheadMin: 1, allowStairs: false });
  assert.ok(Math.abs(custom.ratio - 0.4) < Number.EPSILON);
  assert.equal(createCustomMobilityProfile({ name: '跑步', short: 'RUN', ratio: 0.5 }).speedKmh, 9.6);
  let profiles = upsertMobilityProfile(DEFAULT_MOBILITY_PROFILES, custom);
  assert.equal(profiles.at(-1).id, 'scooter');
  profiles = upsertMobilityProfile(profiles, { ...custom, speedKmh: 15 });
  assert.equal(profiles.filter(p => p.id === 'scooter').length, 1);
  assert.ok(Math.abs(profiles.at(-1).ratio - 4.8 / 15) < Number.EPSILON);
  profiles = upsertMobilityProfile(profiles, { ...byId('bike'), name: '通勤自行车', overheadMin: 0 });
  assert.equal(profiles.find(p => p.id === 'bike').name, '通勤自行车');
  // 2.0.9 起允许删除任意通行方式（含内置方式），但始终至少保留最后 1 种
  const afterDeleteBike = removeMobilityProfile(profiles, 'bike');
  assert.equal(afterDeleteBike.some(p => p.id === 'bike'), false);
  assert.equal(afterDeleteBike.length, profiles.length - 1);
  assert.equal(removeMobilityProfile(profiles, 'scooter').some(p => p.id === 'scooter'), false);
  const singleOnly = [byId('walk')];
  assert.deepEqual(removeMobilityProfile(singleOnly, 'walk'), singleOnly);
  for (const input of [
    { name: '', short: 'X', speedKmh: 4 },
    { name: '坏值', short: 'X', speedKmh: -3 },
    { name: '坏值', short: 'X', ratio: 0 },
    { name: '坏值', short: 'X', speedKmh: 3, ratio: 2 },
  ]) assert.throws(() => createCustomMobilityProfile(input));
});

function recoveryFixture() {
  const mobility = byId('walk');
  const input = {
    start: '宿舍起点', goal: '主教学楼', now: 600, deadline: 613,
    edges: [['宿舍起点', '主教学楼', 20]],
    base_edges: [['宿舍起点', '主教学楼', 20]],
    tasks: [],
  };
  const currentPlan = plan(input);
  return { input, currentPlan, mobility, profiles: DEFAULT_MOBILITY_PROFILES };
}

test('fastest audited recovery chooses the best allowed profile and returns the audited plan', () => {
  const { input, currentPlan, mobility, profiles } = recoveryFixture();
  const result = suggestFastestMobilityRecovery(campus, input, currentPlan, mobility.id, profiles);
  assert.equal(result.suggested, true);
  assert.equal(result.mobilityId, 'ebike');
  assert.ok(result.savedMinutes >= 3);
  assert.equal(result.result.status, 'ok');
  assert.ok(result.result.arrival <= input.deadline);
  const chosen = profiles.find(p => p.id === result.mobilityId);
  assert.ok(chosen);
  const recalc = plan({ ...input, edges: resolveCampusV2ToPlannerEdges(campus, chosen) });
  assert.deepEqual(result.result, recalc);
  const closedCampus = setEdgeAttr(campus, 'b1', 'blocked');
  const noRecovery = suggestFastestMobilityRecovery(closedCampus, input, currentPlan, mobility.id, profiles);
  assert.equal(noRecovery.suggested, false);
  assert.equal(noRecovery.mobilityId, null);
});

const executionFixture = () => {
  const snapshot = {
    start: '宿舍起点', goal: '主教学楼', now: 600, deadline: 614,
    edges: [['宿舍起点', '主教学楼', 8]], tasks: [],
  };
  const routePlan = plan(snapshot);
  return {
    tripId: 'trip-1', campusId: campus.id, mobilityId: 'walk', phase: 'travel',
    currentStopIndex: 0, legStartedAtIso: localIso(10, 0),
    snapshot, plan: routePlan,
    stops: [{
      stopId: 'stop-1', nodeId: 'main', placeName: '主教学楼', label: '取件',
      credential: { kind: 'plain', code: null, note: '' }, estMoveMin: 8,
      estHandleMin: 4, queueDeltaMin: 0, driftMin: 0, status: 'traveling',
    }],
    isIncidentActive: false, updatedAt: localIso(10, 0),
  };
};

test('two-beat trip arrival, handling, completion and undo restore the previous stop', () => {
  const initial = executionFixture();
  const arrived = advanceTwoBeatTrip(initial, 'arrive', localIso(10, 8));
  assert.equal(arrived.execution.phase, 'handle');
  assert.equal(arrived.execution.stops[0].status, 'handling');
  assert.equal(arrived.execution.stops[0].actualArriveIso, localIso(10, 8));
  assert.equal(arrived.driftExceeded, false);
  const done = advanceTwoBeatTrip(arrived.execution, 'complete_stop', localIso(10, 12));
  assert.equal(done.execution.stops[0].status, 'cleared');
  const undone = advanceTwoBeatTrip(done.execution, 'undo_stop', localIso(10, 12, 1));
  assert.equal(undone.execution.stops[0].status, 'handling');
  assert.equal(undone.execution.stops[0].actualDoneIso ?? null, null);
  const skipped = advanceTwoBeatTrip(initial, { type: 'skip_stop' }, localIso(10, 0));
  assert.equal(skipped.execution.stops[0].status, 'skipped');
  const unskipped = advanceTwoBeatTrip(skipped.execution, 'undo_stop', localIso(10, 0, 1));
  assert.equal(unskipped.execution.stops[0].status, 'traveling');
  const finished = advanceTwoBeatTrip(done.execution, 'finish_trip', localIso(10, 12, 1));
  assert.equal(finished.execution.phase, 'class');
});

test('queue additions recalculate stop drift, use strict two-minute threshold and reject negative values', () => {
  const initial = executionFixture();
  const within = advanceTwoBeatTrip(initial, { type: 'add_queue', minutes: 2 }, localIso(10, 10));
  assert.equal(within.execution.stops[0].queueDeltaMin, 2);
  assert.equal(within.driftExceeded, false);
  const onThreshold = advanceTwoBeatTrip(initial, 'arrive', localIso(10, 10));
  assert.equal(onThreshold.driftExceeded, false);
  const over = advanceTwoBeatTrip(initial, 'arrive', localIso(10, 11));
  assert.equal(over.driftExceeded, true);
  assert.ok(Math.abs(over.execution.stops[0].driftMin) > 2);
  assert.throws(() => advanceTwoBeatTrip(initial, { type: 'add_queue', minutes: -1 }, localIso(10, 0)));
});

test('incident recovery returns one option for each audited recovery action', () => {
  const execution = executionFixture();
  const options = buildIncidentRecoveryOptions(campus, execution, 8, DEFAULT_MOBILITY_PROFILES);
  assert.deepEqual(options.map(option => option.action), [
    'switch_fast_mobility', 'defer_optional_to_pool', 'abort_to_goal',
  ]);
  assert.ok(options.every(option => typeof option.title === 'string' && option.title.length > 0));
  assert.equal(typeof options[0].recommendedMobilityId, 'string');
  assert.ok(options[0].projectedMarginMin >= 0);
  assert.deepEqual(options[1].deferredStopIds, []);
  assert.equal(options[2].projectedMarginMin, null);
});

