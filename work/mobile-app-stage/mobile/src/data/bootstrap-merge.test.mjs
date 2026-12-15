import assert from 'node:assert/strict';
import test from 'node:test';

import { planBootstrapMerge } from './bootstrap-merge.ts';

const entity = (entity_type, entity_id, snapshot, revision = 0) => ({
  entity_type, entity_id, snapshot, revision, deleted: false,
});

test('applies matching remote data and records local-only items for import choice', () => {
  const decisions = planBootstrapMerge(
    [entity('study_task', 'local', { label: '手机事项' })],
    [entity('profile', 'personal', { buffer: 12 })],
    new Set(),
  );

  assert.equal(decisions[0].kind, 'apply');
  assert.deepEqual(decisions[1], {
    kind: 'conflict',
    local: entity('study_task', 'local', { label: '手机事项' }),
    remote: null,
    queued: false,
  });
});

test('preserves differing or queued same-id local data as a conflict', () => {
  const local = entity('study_task', 'same', { label: '手机版本' });
  const remote = entity('study_task', 'same', { label: '电脑版本' }, 2);
  const [decision] = planBootstrapMerge([local], [remote], new Set(['study_task:same']));

  assert.equal(decision.kind, 'conflict');
  assert.equal(decision.local, local);
  assert.equal(decision.remote, remote);
  assert.equal(decision.queued, true);
});

test('applies byte-equal entities when they have no pending local edit', () => {
  const current = entity('profile', 'personal', { buffer: 15 }, 1);
  const [decision] = planBootstrapMerge([current], [current], new Set());

  assert.deepEqual(decision, { kind: 'apply', entity: current });
});
