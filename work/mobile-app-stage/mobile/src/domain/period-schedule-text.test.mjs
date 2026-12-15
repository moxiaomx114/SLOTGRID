import assert from 'node:assert/strict';
import test from 'node:test';

import { parsePeriodScheduleTextLocal, validatePeriodScheduleAgentOutput } from './period-schedule-text.ts';

test('local period recognition extracts school day sections, lunch gap, evening classes and winter offset', () => {
  const result = parsePeriodScheduleTextLocal(`
    教学作息时间表
    第一节 ８：００-８：４５，课间 8:45—8:55，第二节 8:55—9:40，第三节 10:00 至 10:45，第四节 10:55-11:40
    午休 11:40—14:00
    第五节 14:00-14:45，第六节 14:55-15:40，第七节 16:00-16:45，第八节 16:55-17:40
    晚间第九节 19:00-19:45，第十节 19:55-20:40，第十一节 20:50-21:35
    冬令时下午提前 30 分钟
  `, '示例大学');
  assert.equal(result.name, '示例大学作息表');
  assert.equal(result.periods.length, 11);
  assert.deepEqual([result.morningCount, result.afternoonCount, result.eveningCount], [4, 4, 3]);
  assert.equal(result.winterOffsetMin, 30);
  assert.match(result.summary, /11 节/);
});

test('period schedule validation filters invalid and overlapping AI rows and enforces the supported range', () => {
  const result = validatePeriodScheduleAgentOutput({ periods: [
    { period: 1, startTime: '8:00', endTime: '08:45' },
    { period: 2, startTime: '08:40', endTime: '09:20' },
    { period: 3, startTime: '08:55', endTime: '09:40' },
    { period: 4, startTime: '10:00', endTime: '10:45' },
    { period: 5, startTime: '10:55', endTime: '11:40' },
  ] });
  assert.equal(result.periods.length, 4);
  assert.equal(result.periods[0].startTime, '08:00');
  assert.deepEqual(result.periods.map((period) => period.period), [1, 2, 3, 4]);
  assert.throws(() => validatePeriodScheduleAgentOutput({ periods: [] }), /至少 4 节/);
});
