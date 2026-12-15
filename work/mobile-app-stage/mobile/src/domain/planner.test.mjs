import assert from 'node:assert/strict';
import test from 'node:test';

import { audit, plan, routeMetrics } from './planner.ts';

function task(id, place, required, service, queue = 0, opens = 0, closes = 700, priority = 1) {
  return { id, label: id, place, required, service, queue, opens, closes, priority };
}

function snapshot() {
  return {
    start: 'A',
    goal: 'B',
    now: 600,
    deadline: 625,
    class_time: 635,
    buffer: 10,
    edges: [['A', 'Shop', 3], ['Shop', 'Office', 2], ['Office', 'B', 5], ['Shop', 'B', 3]],
    tasks: [task('required', 'Shop', true, 6, 4, 605), task('optional', 'Office', false, 5)],
  };
}

test('plans walk, opening wait, queue, and service in order', () => {
  const input = snapshot();
  const result = plan(input);

  assert.equal(result.status, 'ok');
  assert.deepEqual(result.stops.map(({ id, arrival, begin, end }) => ({ id, arrival, begin, end })), [
    { id: 'optional', arrival: 605, begin: 605, end: 610 },
    { id: 'required', arrival: 612, begin: 616, end: 622 },
  ]);
  assert.equal(result.arrival, 625);
  assert.deepEqual(audit(input, result), []);
});

test('defers an optional errand when it would miss the latest arrival', () => {
  const input = snapshot();
  input.deadline = 624;
  input.class_time = 634;
  const result = plan(input);

  assert.deepEqual(result.skipped, ['optional']);
  assert.equal(result.arrival, 618);
  assert.deepEqual(routeMetrics(input, result), {
    estimated_arrival: 618,
    latest_arrival: 624,
    adjustable_minutes: 6,
    actual_class_early_minutes: 16,
    required_lead_minutes: 10,
  });
});

test('hands off an impossible required errand and the independent audit accepts the handoff', () => {
  const input = snapshot();
  input.tasks[0].closes = 608;
  const result = plan(input);

  assert.equal(result.status, 'handoff');
  assert.equal(result.arrival, null);
  assert.deepEqual(result.stops, []);
  assert.deepEqual(audit(input, result), []);
});

test('independent audit rejects changed queue timing and forged arrivals', () => {
  const input = snapshot();
  const result = plan(input);
  input.tasks[0].queue = 20;

  assert.ok(audit(input, result).length > 0);
  assert.ok(audit(snapshot(), { ...result, arrival: true }).length > 0);
});

test('matches the desktop noon route fixture', () => {
  const input = {
    start: 'A',
    goal: 'B',
    now: 705,
    deadline: 770,
    edges: [['A', 'Dining', 5], ['Dining', 'Print', 6], ['Print', 'Parcel', 5], ['Parcel', 'B', 8]],
    tasks: [
      task('meal', 'Dining', true, 20, 0, 600, 840),
      task('print', 'Print', true, 6, 0, 600, 840),
      task('parcel', 'Parcel', false, 5, 0, 600, 840),
    ],
  };
  const result = plan(input);

  assert.deepEqual(result.stops.map(({ id, end }) => [id, end]), [['meal', 730], ['print', 742], ['parcel', 752]]);
  assert.equal(result.arrival, 760);
  assert.deepEqual(audit(input, result), []);
});

test('matches desktop replanning after the queue estimate changes', () => {
  const input = {
    start: 'Parcel',
    goal: 'B',
    now: 747,
    deadline: 770,
    edges: [['A', 'Dining', 5], ['Dining', 'Print', 6], ['Print', 'Parcel', 5], ['Parcel', 'B', 8]],
    tasks: [task('parcel', 'Parcel', false, 5, 20, 600, 840)],
  };
  const result = plan(input);

  assert.deepEqual(result.skipped, ['parcel']);
  assert.equal(result.arrival, 755);
  assert.ok(result.advice.join(' ').includes('12:42'));
  assert.ok(result.advice.join(' ').includes('12:37'));
  assert.deepEqual(audit(input, result), []);
});
