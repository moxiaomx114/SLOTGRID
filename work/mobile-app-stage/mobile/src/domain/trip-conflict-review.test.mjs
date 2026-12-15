import assert from 'node:assert/strict';
import test from 'node:test';

import { canStartNewTripRoute, hasPendingTripRouteReview, replanConflictedTrip, replanPersistedTrip } from './trip-conflict-review.ts';

test('a changed active trip receives a fresh audited route and requires user confirmation', () => {
  const snapshot = {
    start: '教学楼A', goal: '教学楼B', now: 730, deadline: 770, class_time: 780, buffer: 10,
    edges: [['教学楼A', '食堂', 5], ['食堂', '打印店', 6], ['打印店', '驿站', 5], ['驿站', '教学楼B', 8]],
    tasks: [],
  };

  const review = replanConflictedTrip(snapshot);

  assert.equal(review.requiresConfirmation, true);
  assert.equal(review.plan.status, 'ok');
  assert.equal(review.plan.arrival, 754);
  assert.deepEqual(review.auditIssues, []);
});

test('a persisted trip conflict replans from the latest completed stop and preserves source data', () => {
  const persistedSnapshot = {
    trip_id: 'trip-1',
    date: '2026-12-04',
    start: '教学楼A',
    now: 730,
    goal: '教学楼B',
    deadline: 800,
    class_time: 810,
    buffer: 10,
    edges: [['教学楼A', '食堂', 5], ['食堂', '教学楼B', 8]],
    all_tasks: [{
      id: 'lunch', label: '午餐', place: '食堂', service: 5, opens: 700,
      closes: 780, queue: 0, priority: 1, required: false,
    }],
    done: ['lunch'],
    closed: false,
    revision: 2,
    sources: { schedule: '电脑课程表', tasks: { lunch: '食堂资料' } },
  };

  const result = replanPersistedTrip(persistedSnapshot, 750);

  assert.equal(result.review.snapshot.start, '食堂');
  assert.equal(result.review.snapshot.now, 750);
  assert.equal(result.review.plan.status, 'ok');
  assert.equal(result.review.plan.arrival, 758);
  assert.deepEqual(result.review.auditIssues, []);
  assert.deepEqual(result.snapshot.all_tasks, persistedSnapshot.all_tasks);
  assert.deepEqual(result.snapshot.sources, persistedSnapshot.sources);
  assert.equal(result.snapshot.revision, 3);
});

test('a persisted trip with an invalid task cannot enter the route review flow', () => {
  assert.throws(() => replanPersistedTrip({
    start: '教学楼A', goal: '教学楼B', deadline: 800,
    edges: [], all_tasks: [{ id: 'broken' }], done: [],
  }, 750), /待办资料不完整/);
});

test('a selected trip stays hidden from active controls until route review is confirmed', () => {
  assert.equal(hasPendingTripRouteReview({ snapshot: { trip_id: 'trip-1' }, deleted: false }), true);
  assert.equal(hasPendingTripRouteReview({ snapshot: { trip_id: 'trip-1' }, deleted: true }), false);
  assert.equal(hasPendingTripRouteReview(null), false);
  assert.equal(canStartNewTripRoute(true), false);
  assert.equal(canStartNewTripRoute(false), true);
});
