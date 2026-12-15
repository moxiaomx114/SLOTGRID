import test from 'node:test';
import assert from 'node:assert/strict';
import { isLocalDate } from './planner-v2.ts';
import { requirePlannerDraft, enforcePlannerAudit, affectedPlannerDates, persistNegotiation } from './planner-commit.ts';

test('focus settlement accepts a real local calendar date', () => {
  assert.equal(isLocalDate('2026-12-08'), true);
  assert.equal(isLocalDate('2026-02-30'), false);
  assert.equal(isLocalDate('2026-12-8'), false);
});

test('both commit paths reject stale or cross-campus versions and hard audit errors', () => {
  const draft = { campusId: 'a', createdAt: 100 };
  assert.equal(requirePlannerDraft(draft, 'v1', 'v1', 'a', 'a', 101), draft);
  assert.throws(() => requirePlannerDraft(draft, undefined, 'v1', 'a', 'a', 101), /重新生成预览/);
  assert.throws(() => requirePlannerDraft(draft, 'v1', 'v1', 'a', 'b', 101), /重新生成预览/);
  assert.throws(() => requirePlannerDraft(draft, 'v1', 'v1', 'a', 'a', 1_000_000), /重新生成预览/);
  assert.throws(() => enforcePlannerAudit({ ddlLocked: true, issues: [] }), /Tier 3 审计已拦截/);
  assert.throws(() => enforcePlannerAudit({ ddlLocked: false, issues: ['时段重叠'] }), /时段重叠/);
});

test('a cross-day move clears its original date and writes the target before recording one sample', async () => {
  const original = { id: 'old', date: '2026-12-08' };
  const moved = { id: 'new', date: '2026-12-09' };
  const dates = affectedPlannerDates([original], [moved]);
  const writes = [];
  const plan = { dates, events: [{ id: 'changed' }], blocks: [moved], campusId: 'a' };
  const store = {
    upsertEventV2: async (event) => writes.push(event.id),
    syncDateBlocksV2: async (day, blocks, campus) => { writes.push([day, blocks, campus]); return blocks; },
    recordEpisodicSampleV2: async () => writes.push('sample'),
  };
  await persistNegotiation(plan, {}, store);
  assert.deepEqual(writes, ['changed', [original.date, [], 'a'], [moved.date, [moved], 'a'], 'sample']);
  writes.length = 0;
  await assert.rejects(persistNegotiation(plan, {}, { ...store, syncDateBlocksV2: async (day) => {
    if (day === moved.date) throw new Error('存储失败');
    return [];
  } }), /存储失败/);
  assert.deepEqual(writes, ['changed']);
  writes.length = 0;
  await assert.rejects(persistNegotiation(plan, {}, { ...store, upsertEventV2: async () => { throw new Error('事件失败'); } }), /事件失败/);
  assert.deepEqual(writes, []);
});
