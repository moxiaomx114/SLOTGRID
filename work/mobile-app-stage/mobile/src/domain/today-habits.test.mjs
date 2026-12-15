import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTodayHabitEntries, todayHabitInstanceId } from './today-habits.ts';

const date = '2026-12-14';
const campusId = 'campus-1';

test('today habit instances merge desktop and local rules while preserving done and skipped status', () => {
  const rules = [
    { id: 'desktop-rule', campusId, title: '背单词', durationMin: 30, weekdays: [1, 2, 3, 4, 5, 6, 7] },
    { id: 'mobile-rule', campusId, title: '拉伸', durationMin: 15, source: 'mobile', weekdays: [1] },
    { id: 'other-campus', campusId: 'campus-2', title: '异地习惯', durationMin: 20, weekdays: [1] },
  ];
  const instances = [
    { id: 'desktop-instance', ruleId: 'desktop-rule', date, status: 'done' },
    { id: 'mobile-instance', ruleId: 'mobile-rule', date, status: 'skipped' },
  ];

  const entries = buildTodayHabitEntries([], rules, instances, date, campusId);

  assert.deepEqual(entries.map(({ ruleId, status, source }) => [ruleId, status, source]), [
    ['desktop-rule', 'done', 'desktop_rule'],
    ['mobile-rule', 'skipped', 'mobile_rule'],
  ]);
  assert.match(todayHabitInstanceId('desktop-rule', date), /^habit-[a-f0-9]+-2026-12-14$/);
});

test('local recurring events use the instance state without changing their recurring definition', () => {
  const event = { id: 'event-habit', title: '读书', category: 'habit', durationMin: 25,
    priority: 'MID', nodeId: null, placeName: '', deadlineText: null, deadlineIso: null,
    credential: { kind: 'plain', code: null, note: '' }, completed: false, lastCompletedDate: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
  const skipped = { id: 'event-instance', ruleId: event.id, date, status: 'skipped' };

  const [entry] = buildTodayHabitEntries([event], [], [skipped], date, campusId);

  assert.equal(entry.status, 'skipped');
  assert.equal(entry.source, 'local_event');
  assert.equal(event.completed, false);
  assert.equal(event.lastCompletedDate, null);
});
