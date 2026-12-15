import assert from 'node:assert/strict';
import test from 'node:test';
import { expandHabitRulesForWeek } from './habit-schedule.ts';

const startDate = '2026-12-15';
const campusId = 'north';
const restRules = {
  pressure: 'balanced', lunchStart: '12:00', lunchEnd: '13:15', quietStart: '23:00',
  quietEnd: '06:30', maxConsecutiveBlocks: 3,
};
const gaps = Array.from({ length: 7 }, (_, offset) => {
  const date = new Date(`${startDate}T12:00:00`);
  date.setDate(date.getDate() + offset);
  const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return { id: `gap-${key}`, date: key, startMin: 360, endMin: 720 };
});

test('habit rules expand once across seven days, respecting preference, exceptions, and instance status', () => {
  const rule = { id: 'daily-vocab', title: '背单词', durationMin: 30, weekdays: [1, 2, 3, 4, 5, 6, 7],
    timePreference: 'morning', exceptions: ['2026-12-16'], status: 'active', startDate };
  const doneInstance = { id: 'done', ruleId: rule.id, date: '2026-12-17', status: 'done' };
  const skippedInstance = { id: 'skipped', ruleId: rule.id, date: '2026-12-18', status: 'skipped' };
  const existingBlock = { id: 'already-today', eventId: `habit:${rule.id}`, ruleId: rule.id,
    date: startDate, startMin: 480, endMin: 510, status: 'placed', campusId, updatedAt: '2026-12-15T08:00:00Z' };
  const input = { rules: [rule], events: [], blocks: [existingBlock], gaps,
    instances: [doneInstance, skippedInstance], startDate, campusId, restRules };

  const expansion = expandHabitRulesForWeek(input);
  assert.deepEqual(expansion.blocks.map((block) => block.date), ['2026-12-19', '2026-12-20', '2026-12-21']);
  assert.ok(expansion.blocks.every((block) => block.startMin >= 360 && block.endMin <= 720));
  assert.equal(expansion.events[0].id, `habit:${rule.id}`);
  assert.equal(expansion.events[0].sourceRef, `habit-rule:${rule.id}`);
  assert.equal(expansion.instances.some((instance) => instance.date === '2026-12-17' || instance.date === '2026-12-18'), false);

  const repeated = expandHabitRulesForWeek({ ...input, blocks: [...input.blocks, ...expansion.blocks] });
  assert.deepEqual(repeated.blocks, []);
});
