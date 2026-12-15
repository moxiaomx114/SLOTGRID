import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_CAMPUS_PROFILES_V2, resolveCampusV2ToPlannerEdges } from './campus-v2.ts';
import { DEFAULT_MOBILITY_PROFILES } from './contracts.ts';
import { advanceTwoBeatTrip } from './mobility-v2.ts';
import { audit, plan } from './planner.ts';
import {
  buildActiveTripExecutionFromConfirmed,
  buildQuickDemoTripExecution,
  computeMarginGauge,
  deriveStandbyBrief,
  formatCredentialCard,
  getTripTelemetry,
} from './trip-v2.ts';

const campus = DEFAULT_CAMPUS_PROFILES_V2.find(profile => profile.id === 'jlu_south');
const walk = DEFAULT_MOBILITY_PROFILES.find(profile => profile.id === 'walk');
const monday = (hours, minutes) => new Date(2026, 11, 7, hours, minutes);
const course = (title, place, time, end_time, fields = {}) => ({
  title, place, time, end_time, weekdays: [1], valid_from: '2026-12-07',
  valid_to: '2026-12-07', delivery: 'offline', ...fields,
});
const morning = course('物理实验', '逸夫教学楼', 480, 540);
const next = course('高等数学', '李四光教学楼', 660, 710);

function confirmedFixture() {
  const task = (id, label, place, service, queue) => ({
    id, label, place, service, queue, opens: 0, closes: 1440, priority: 2, required: true,
  });
  const snapshot = {
    start: '宿舍南苑', goal: '李四光教学楼', now: 600, deadline: 675, class_time: 680, buffer: 5,
    edges: resolveCampusV2ToPlannerEdges(campus, walk),
    tasks: [
      task('lunch', '领取午餐', '萃文食堂', 3, 0),
      task('parcel', '拿包裹', '菜鸟驿站', 4, 2),
    ],
  };
  const route = plan(snapshot);
  assert.equal(route.status, 'ok');
  assert.deepEqual(route.stops.map(stop => stop.id), ['parcel', 'lunch']);
  return { snapshot, route };
}

test('standby uses the current local weekday, inclusive course dates and a half-open class interval', () => {
  const unrelated = [
    course('已结束的学期', '中心图书馆', 480, 710, { valid_to: '2026-12-06' }),
    course('下一学期', '中心图书馆', 480, 710, { valid_from: '2026-12-08' }),
    course('周二课程', '中心图书馆', 480, 710, { weekdays: [2] }),
  ];
  const catalog = [next, ...unrelated, morning];
  const opening = deriveStandbyBrief(campus, catalog, walk, monday(8, 0));
  assert.equal(opening.mode, 'class');
  assert.equal(opening.originSource, 'class');
  assert.equal(opening.currentCourse.title, morning.title);
  assert.equal(opening.nextCourse.title, next.title);
  assert.equal(opening.classProgress, 0);
  assert.equal(opening.remainingClassMin, 60);
  const halfway = deriveStandbyBrief(campus, catalog, walk, monday(8, 30));
  assert.equal(halfway.classProgress, 0.5);
  assert.equal(halfway.remainingClassMin, 30);
  assert.equal(halfway.originNodeId, 'yifu');

  const between = deriveStandbyBrief(campus, catalog, walk, monday(9, 0));
  assert.equal(between.mode, 'idle');
  assert.equal(between.currentCourse, null);
  assert.equal(between.nextCourse.title, next.title);
  assert.equal(between.countdownMin, 120);
  assert.equal(between.travelMin, 5);
  assert.equal(between.netFreeMin, 115);
  assert.equal(between.originSource, 'previous_course');
  assert.equal(between.originNodeId, 'yifu');
  assert.equal(between.goalNodeId, 'lisiguang');
  assert.deepEqual(catalog.map(row => row.title), [next.title, ...unrelated.map(row => row.title), morning.title]);
});

test('a valid manual correction overrides the latest finished class, then the campus default applies', () => {
  const older = course('自习课', '中心图书馆', 420, 470);
  const catalog = [morning, next, older];
  const from = id => deriveStandbyBrief(campus, catalog, walk, monday(10, 0), id);
  assert.equal(from('canteen').originNodeId, 'canteen');
  assert.equal(from('deleted-building').originNodeId, 'yifu');
  assert.equal(from('deleted-building').originSource, 'previous_course');
  assert.equal(from(undefined).originNodeId, 'yifu');
  const beforeFirst = deriveStandbyBrief(campus, catalog, walk, monday(6, 0));
  assert.equal(beforeFirst.originNodeId, campus.defaultStartNodeId);
  assert.equal(beforeFirst.originSource, 'default');
  assert.equal(beforeFirst.nextCourse.title, older.title);
  const afterLast = deriveStandbyBrief(campus, catalog, walk, monday(18, 0));
  assert.equal(afterLast.originNodeId, 'lisiguang');
  assert.equal(afterLast.nextCourse, null);
  assert.equal(afterLast.countdownMin, null);
  assert.equal(afterLast.netFreeMin, 0);
  const noCourses = deriveStandbyBrief(campus, [], walk, monday(10, 0));
  assert.equal(noCourses.currentCourse, null);
  assert.equal(noCourses.nextCourse, null);
  assert.equal(noCourses.originNodeId, campus.defaultStartNodeId);
  assert.equal(noCourses.goalNodeId, campus.defaultGoalNodeId);
});

test('online classes have no walkable origin, while disconnected and absent routes contribute no free time', () => {
  const online = [
    course('网课', '线上课堂', 540, 630, { delivery: 'online' }),
    course('下一课', '李四光教学楼', 660, 710),
  ];
  const brief = deriveStandbyBrief(campus, online, walk, monday(10, 0));
  assert.equal(brief.mode, 'class');
  assert.equal(brief.originNodeId, 'dorm');
  assert.equal(brief.originSource, 'class');
  assert.equal(brief.travelMin, 14);
  assert.equal(brief.netFreeMin, 0);
  const afterOnline = deriveStandbyBrief(campus, online, walk, monday(10, 30));
  assert.equal(afterOnline.mode, 'idle');
  assert.equal(afterOnline.originNodeId, campus.defaultStartNodeId);
  assert.equal(afterOnline.travelMin, 0);
  assert.equal(afterOnline.netFreeMin, 30);

  const disconnected = {
    ...campus,
    edges: campus.edges.filter(edge => !['e3', 'e4', 'e5', 'e6', 'e7', 'e8'].includes(edge.id)),
  };
  const unreachable = deriveStandbyBrief(disconnected, [next], walk, monday(10, 0));
  assert.equal(unreachable.travelMin, null);
  assert.equal(unreachable.netFreeMin, 0);

  const noFollowingClass = deriveStandbyBrief(campus, [morning], walk, monday(10, 0));
  assert.equal(noFollowingClass.travelMin, 5);
  assert.equal(noFollowingClass.netFreeMin, 0);
});

test('confirmed route execution preserves stop order and attaches exact-place credentials', () => {
  const { snapshot, route } = confirmedFixture();
  const receipts = {
    '菜鸟驿站': { kind: 'pickup', code: 'PK-42', note: '南门柜台' },
    '萃文食堂': { kind: 'food', code: 'F8', note: '一楼窗口' },
  };
  const execution = buildActiveTripExecutionFromConfirmed(campus, walk, snapshot, route, receipts);
  assert.equal(execution.phase, 'travel');
  assert.equal(execution.currentStopIndex, 0);
  assert.equal(execution.stops.length, 2);
  assert.deepEqual(execution.stops.map(stop => stop.stopId), route.stops.map(stop => stop.id));
  assert.deepEqual(execution.stops.map(stop => stop.nodeId), ['cainiao', 'canteen']);
  assert.deepEqual(execution.stops.map(stop => stop.credential), [receipts['菜鸟驿站'], receipts['萃文食堂']]);
  assert.equal(execution.stops[0].estMoveMin, 5);
  assert.equal(execution.stops[0].estHandleMin, 6);
  assert.equal(execution.stops[0].queueDeltaMin, 0);
  assert.equal(execution.isIncidentActive, false);
  assert.ok(Number.isFinite(Date.parse(execution.updatedAt)));

  const withoutCredentials = buildActiveTripExecutionFromConfirmed(campus, walk, snapshot, route);
  assert.ok(withoutCredentials.stops.every(stop => stop.credential.kind === 'plain'));
  assert.deepEqual(audit(snapshot, route), []);
  assert.throws(() => buildActiveTripExecutionFromConfirmed(campus, walk, snapshot, {
    ...route, arrival: snapshot.deadline + 1,
  }));
  assert.throws(() => buildActiveTripExecutionFromConfirmed(campus, walk, snapshot, {
    ...route, stops: [...route.stops, route.stops[0]],
  }));
});

test('quick demo builds a navigable route and rejects invalid locations or negative budget', () => {
  const execution = buildQuickDemoTripExecution(campus, walk, 'dorm', 'lisiguang', 45);
  assert.equal(execution.phase, 'travel');
  assert.ok(execution.stops.length >= 1);
  assert.equal(new Set(execution.stops.map(stop => stop.stopId)).size, execution.stops.length);
  assert.equal(execution.stops[0].status, 'traveling');
  assert.equal(execution.snapshot.start, '宿舍南苑');
  assert.equal(execution.snapshot.goal, '李四光教学楼');
  assert.equal(execution.isIncidentActive, false);
  assert.throws(() => buildQuickDemoTripExecution(campus, walk, 'unknown-node', 'lisiguang', 45));
  assert.throws(() => buildQuickDemoTripExecution(campus, walk, 'dorm', 'lisiguang', -1));
});

test('the trip keeps arrival and completion as two beats and reaudits only drift strictly over two minutes', () => {
  const { snapshot, route } = confirmedFixture();
  const execution = buildActiveTripExecutionFromConfirmed(campus, walk, snapshot, route);
  const stop = execution.stops[0];
  const arrivedOnTime = advanceTwoBeatTrip(execution, 'arrive', new Date(Date.parse(execution.legStartedAtIso) + stop.estMoveMin * 60_000).toISOString());
  assert.equal(arrivedOnTime.execution.phase, 'handle');
  assert.equal(arrivedOnTime.execution.stops[0].status, 'handling');
  assert.equal(arrivedOnTime.driftExceeded, false);
  const arrivedLate = advanceTwoBeatTrip(execution, 'arrive', new Date(Date.parse(execution.legStartedAtIso) + (stop.estMoveMin + 3) * 60_000).toISOString());
  assert.equal(arrivedLate.driftExceeded, true);
  const completed = advanceTwoBeatTrip(arrivedOnTime.execution, 'complete_stop', arrivedOnTime.execution.updatedAt);
  assert.equal(completed.execution.stops[0].status, 'cleared');
  assert.equal(completed.execution.phase, 'travel');
  assert.equal(completed.execution.currentStopIndex, 1);
  const undone = advanceTwoBeatTrip(completed.execution, 'undo_stop', completed.execution.updatedAt);
  assert.equal(undone.execution.currentStopIndex, 0);
  assert.equal(undone.execution.stops[0].status, 'handling');
});

test('execution telemetry starts at the current building and returns an audited remaining route and margin', () => {
  const { snapshot, route } = confirmedFixture();
  const execution = buildActiveTripExecutionFromConfirmed(campus, walk, snapshot, route);
  const afterTwoMinutes = new Date(Date.parse(execution.legStartedAtIso) + 2 * 60_000);
  const first = getTripTelemetry(campus, walk, execution, afterTwoMinutes);
  assert.equal(first.currentNodeId, 'dorm');
  assert.equal(first.goalNodeId, 'lisiguang');
  assert.equal(first.remainingSnapshot.now, snapshot.now + 2);
  assert.equal(first.remainingPlan.status, 'ok');
  assert.equal(first.arrivalMin, first.remainingPlan.arrival);
  assert.equal(first.marginMin, snapshot.deadline - first.arrivalMin);
  assert.deepEqual(first.remainingSnapshot.tasks.map(task => task.id), ['lunch', 'parcel']);
  assert.equal(first.routeNodeIds[0], 'dorm');
  assert.equal(first.routeNodeIds.at(-1), 'lisiguang');

  const atFirstStop = advanceTwoBeatTrip(
    execution,
    'arrive',
    new Date(Date.parse(execution.legStartedAtIso) + execution.stops[0].estMoveMin * 60_000).toISOString(),
  ).execution;
  const atStop = getTripTelemetry(campus, walk, atFirstStop, new Date(atFirstStop.updatedAt));
  assert.equal(atStop.currentNodeId, 'cainiao');
  assert.equal(atStop.remainingSnapshot.start, '菜鸟驿站');
  assert.equal(atStop.remainingSnapshot.tasks.length, 2);
  assert.ok(atStop.routeMinutes >= 0);
});

test('all credential kinds produce their expected safe labels and Code 39 visibility', () => {
  const cases = [
    [{ kind: 'pickup', code: 'PK-42', note: '驿站柜台' }, '快递取件凭据', true],
    [{ kind: 'food', code: 'F8', note: '食堂窗口' }, '餐饮取餐凭据', true],
    [{ kind: 'booking', code: 'R-2026', note: '图书馆' }, '预约核销凭据', true],
    [{ kind: 'plain', code: 'IGNORED', note: '打印材料' }, '顺路事务', false],
  ];
  for (const [credential, title, showBarcode] of cases) {
    const card = formatCredentialCard(credential);
    assert.equal(card.title, title);
    assert.equal(card.showBarcode, showBarcode);
    assert.equal(card.note, credential.note);
  }
  assert.equal(formatCredentialCard(cases[0][0]).code, 'PK-42');
  assert.equal(formatCredentialCard(cases[3][0]).code, '');

  const noCode = formatCredentialCard({ kind: 'pickup', code: null, note: '取件' });
  assert.equal(noCode.code, '');
  assert.equal(noCode.showBarcode, false);
});

test('margin gauge scales over 24 cells, clamps both ends, and classifies the strict thresholds', () => {
  assert.deepEqual(computeMarginGauge(11, 24), { filled: 11, level: 'nominal' });
  assert.deepEqual(computeMarginGauge(10, 24), { filled: 10, level: 'warn' });
  assert.deepEqual(computeMarginGauge(6, 24), { filled: 6, level: 'warn' });
  assert.deepEqual(computeMarginGauge(5, 24), { filled: 5, level: 'critical' });
  assert.deepEqual(computeMarginGauge(0, 24), { filled: 0, level: 'critical' });
  assert.deepEqual(computeMarginGauge(-4, 24), { filled: 0, level: 'critical' });
  assert.deepEqual(computeMarginGauge(25, 24), { filled: 24, level: 'nominal' });
  assert.deepEqual(computeMarginGauge(null, 24), { filled: 0, level: 'critical' });
  assert.equal(computeMarginGauge(24, 0).filled, 0);
});
