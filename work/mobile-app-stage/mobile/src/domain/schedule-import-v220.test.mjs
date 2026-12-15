import assert from 'node:assert/strict';
import test from 'node:test';

import * as schedule from './schedule-intelligence.ts';

const defaults = [[480, 525], [530, 575], [580, 625], [630, 675], [780, 825]];
const course = { title: '工程制图', weekdays: [1], weeksText: '1-8周', building: '教学楼' };

test('LLM source times take precedence over period defaults', () => {
  const [result] = schedule.normalizeLlmScheduleCourses([
    { ...course, startPeriod: 5, endPeriod: 5, startTime: '13:30', endTime: '14:15' },
  ], '2026-09-07', defaults);
  assert.deepEqual([result.time, result.end_time], [810, 855]);
});

test('source periods are sorted, filled from single-period courses, and used as fallback for courses', () => {
  const detected = schedule.buildPeriodScheduleFromLlm([
    { period: 4, startTime: '18:30', endTime: '19:15' },
    { period: 2, startTime: '09:00', endTime: '09:45' },
    { period: 1, startTime: '08:10', endTime: '08:55' },
  ], 4, defaults, [{ ...course, startPeriod: 3, endPeriod: 3, startTime: '13:40', endTime: '14:25' }]);
  assert.deepEqual(detected, {
    periods: [
      { startTime: '08:10', endTime: '08:55' }, { startTime: '09:00', endTime: '09:45' },
      { startTime: '13:40', endTime: '14:25' }, { startTime: '18:30', endTime: '19:15' },
    ],
    periodCount: 4, afternoonStart: '13:40', eveningStart: '18:30', detectedFromSource: true,
  });
  const [result] = schedule.normalizeLlmScheduleCourses([{ ...course, startPeriod: 3 }], '2026-09-07', defaults, detected.periods);
  assert.deepEqual([result.time, result.end_time], [820, 865]);
});

test('overlapping source periods do not overwrite the campus schedule', () => {
  const detected = schedule.buildPeriodScheduleFromLlm([
    { period: 1, startTime: '08:15', endTime: '09:15' },
    { period: 2, startTime: '09:00', endTime: '09:45' },
  ], 2, defaults);
  assert.equal(detected.detectedFromSource, false);
  assert.deepEqual(detected.periods, defaults.slice(0, 2).map(([start, end]) => ({
    startTime: `${String(Math.floor(start / 60)).padStart(2, '0')}:${String(start % 60).padStart(2, '0')}`,
    endTime: `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`,
  })));
});

test('out-of-order source periods fall back, and a single course period does not set the campus schedule', () => {
  const disordered = schedule.buildPeriodScheduleFromLlm([
    { period: 1, startTime: '09:00', endTime: '09:45' },
    { period: 2, startTime: '08:00', endTime: '08:45' },
  ], 2, defaults);
  assert.equal(disordered.detectedFromSource, false);
  assert.deepEqual(disordered.periods, defaults.slice(0, 2).map(([start, end]) => ({
    startTime: `${String(Math.floor(start / 60)).padStart(2, '0')}:${String(start % 60).padStart(2, '0')}`,
    endTime: `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`,
  })));
  const partial = schedule.buildPeriodScheduleFromLlm([], undefined, defaults, [
    { ...course, startPeriod: 5, endPeriod: 5, startTime: '13:30', endTime: '14:15' },
  ]);
  assert.equal(partial.detectedFromSource, false);
  assert.equal(partial.periodCount, defaults.length);
  assert.deepEqual(partial.periods[4], { startTime: '13:00', endTime: '13:45' });
});
