import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { effectivePeriodPairs } from './custom-campus.ts';

const webSlots = readFileSync(new URL('../../android/app/src/main/assets/slotgrid/js/views/slots.js', import.meta.url), 'utf8');

function loadPeriods(state) {
  const grid = { actions: {}, views: {}, state };
  runInNewContext(webSlots, { window: { SLOTGRID: grid }, document: { addEventListener() {} } });
  return grid;
}

const asPairs = (periods) => Array.from(periods, ({ startMin, endMin }) => [startMin, endMin]);

test('retains legacy single-digit hours and uses the same effective clock as native', () => {
  const periodSchedule = {
    id: 'legacy', name: '旧作息表', morningCount: 1, winterOffsetMin: 30,
    periods: [{ startTime: '8:10', endTime: '8:42' }, { startTime: '13:32', endTime: '14:29' }],
  };
  const state = { campus: { periodSchedule, schedule: { start: '07:00' } }, season: 'winter', periodShift: 5 };
  const grid = loadPeriods(state);
  assert.deepEqual(asPairs(grid.periods()), [[495, 527], [787, 844]]);
  assert.deepEqual(asPairs(grid.periods()), effectivePeriodPairs(periodSchedule, 'winter', 5));
  assert.deepEqual(asPairs(grid.periods(undefined, false)), [[490, 522], [782, 839]]);
  state.season = 'summer';
  assert.deepEqual(asPairs(grid.periods()), [[495, 527], [817, 874]]);
  state.season = 'winter';
  periodSchedule.winterOffsetMin = 0;
  assert.deepEqual(asPairs(grid.periods()), [[495, 527], [817, 874]]);
  assert.equal(state.campus.periodSchedule.periods.length, 2);
});

test('generates a missing table once and corrects legacy afternoon and evening starts', () => {
  const state = { campus: {}, season: 'summer' };
  const grid = loadPeriods(state);
  const config = { morningCount: 2, afternoonCount: 2, eveningCount: 2, afternoonStart: '01:30', eveningStart: '06:30' };
  const periods = asPairs(grid.periods(config));
  assert.deepEqual(periods, [[480, 525], [535, 580], [810, 855], [865, 910], [1110, 1155], [1160, 1205]]);
  assert.deepEqual(asPairs(grid.periods({ ...config, duration: 123 })), periods);
});
