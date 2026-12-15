import assert from 'node:assert/strict';
import test from 'node:test';

import { requestWithRetry, SyncHttpError, synchronize } from './sync-engine.ts';

function createRepository(overrides = {}, methodOverrides = {}) {
  const state = {
    bootstrapped: true,
    cursor: 0,
    outbox: [],
    entities: new Map(),
    conflicts: [],
    calls: [],
    ...overrides,
  };
  return {
    state,
    async isBootstrapped() { return state.bootstrapped; },
    async recoverSending() {
      state.calls.push(['recover-sending']);
      state.outbox = state.outbox.map(({ status, ...change }) => change);
    },
    async applyBootstrapSnapshot(snapshot) {
      state.calls.push(['bootstrap', snapshot.cursor]);
      state.bootstrapped = true;
      state.cursor = snapshot.cursor;
    },
    async getCursor() { return state.cursor; },
    async listOutbox() { return [...state.outbox]; },
    async acknowledgeChange(changeId, revision) {
      state.calls.push(['ack', changeId, revision]);
      state.outbox = state.outbox.filter((change) => change.change_id !== changeId);
    },
    async savePushConflict(change, result) {
      state.calls.push(['conflict', change.change_id]);
      state.conflicts.push({ change, result });
    },
    async applyRemotePage(changes, cursor, deviceId) {
      state.calls.push(['pull', cursor]);
      for (const change of changes) {
        if (change.device_id === deviceId) {
          await this.acknowledgeChange(change.change_id, change.revision);
        } else {
          state.entities.set(`${change.entity_type}:${change.entity_id}`, change.snapshot);
        }
      }
      state.cursor = cursor;
    },
    ...methodOverrides,
  };
}

function createClient(responses) {
  const calls = [];
  return {
    calls,
    async request(path, options = {}) {
      calls.push({ path, options });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
  };
}

const credentials = {
  deviceId: 'phone-1',
  token: 'secret-token',
  baseUrl: 'https://192.168.1.20:8765',
  fingerprintSha256: 'a'.repeat(64),
};

test('pushes eligible changes, skips its server echo, then applies remote changes and cursor', async () => {
  const repository = createRepository({
    outbox: [{
      change_id: 'change-1', device_id: 'phone-1', entity_type: 'profile',
      entity_id: 'personal', base_revision: 0, snapshot: { buffer: 15 }, deleted: false,
    }],
  });
  const client = createClient([
    { results: [{ status: 'applied', change_id: 'change-1', revision: 1, seq: 1 }] },
    {
      changes: [
        { seq: 1, change_id: 'change-1', device_id: 'phone-1', revision: 1, entity_type: 'profile', entity_id: 'personal', snapshot: { buffer: 15 } },
        { seq: 2, change_id: 'desktop-1', device_id: 'desktop', revision: 1, entity_type: 'study_task', entity_id: 'print', snapshot: { id: 'print', label: '打印材料' } },
      ],
      next_cursor: 2,
      has_more: false,
    },
  ]);

  const result = await synchronize(repository, client, credentials);

  assert.equal(result.pushed, 1);
  assert.equal(result.pulled, 2);
  assert.equal(repository.state.cursor, 2);
  assert.equal(repository.state.entities.get('study_task:print').label, '打印材料');
  assert.equal(repository.state.outbox.length, 0);
  assert.deepEqual(repository.state.calls[1], ['ack', 'change-1', 1]);
});

test('keeps conflicted entities blocked while continuing other outbox changes', async () => {
  const repository = createRepository({
    outbox: [
      { change_id: 'trip-a', device_id: 'phone-1', entity_type: 'trip', entity_id: 'a', base_revision: 0, snapshot: { trip_id: 'a' }, deleted: false },
      { change_id: 'trip-b', device_id: 'phone-1', entity_type: 'trip', entity_id: 'b', base_revision: 0, snapshot: { trip_id: 'b' }, deleted: false },
    ],
  });
  const client = createClient([
    { results: [{ status: 'conflict', change_id: 'trip-a', conflict_id: 'conflict-a' }] },
    { results: [{ status: 'applied', change_id: 'trip-b', revision: 1, seq: 4 }] },
    { changes: [], next_cursor: 4, has_more: false },
  ]);

  const result = await synchronize(repository, client, credentials);

  assert.equal(result.conflicts, 1);
  assert.deepEqual(repository.state.conflicts.map(({ change }) => change.change_id), ['trip-a']);
  assert.deepEqual(repository.state.outbox.map(({ change_id }) => change_id), ['trip-a']);
  assert.ok(client.calls.some(({ options }) => options.body?.changes?.[0]?.change_id === 'trip-b'));
});

test('does not advance the cursor when a pulled page fails to persist', async () => {
  const repository = createRepository({}, {
    async applyRemotePage() { throw new Error('disk full'); },
  });
  const client = createClient([{
    changes: [{ seq: 1, change_id: 'desktop-1', device_id: 'desktop', revision: 1, entity_type: 'trip', entity_id: 'a', snapshot: { trip_id: 'a' } }],
    next_cursor: 1,
    has_more: false,
  }]);

  await assert.rejects(synchronize(repository, client, credentials), /disk full/);
  assert.equal(repository.state.cursor, 0);
});

test('fetches the initial snapshot before attempting local queued writes', async () => {
  const repository = createRepository({ bootstrapped: false });
  const client = createClient([
    { entities: [], cursor: 8 },
    { results: [{ status: 'applied', change_id: 'change-1', revision: 1, seq: 9 }] },
    { changes: [], next_cursor: 9, has_more: false },
  ]);
  repository.state.outbox = [{
    change_id: 'change-1', device_id: 'phone-1', entity_type: 'profile', entity_id: 'personal',
    base_revision: 0, snapshot: { buffer: 20 }, deleted: false,
  }];

  await synchronize(repository, client, credentials);

  assert.equal(repository.state.calls[1][0], 'bootstrap');
  assert.equal(client.calls[0].path, '/sync/snapshot');
  assert.equal(client.calls[1].path, '/sync/push');
});

test('retries a transient server failure with the same idempotency key', async () => {
  const change = { change_id: 'stable-change-id', snapshot: { label: '复习' } };
  const calls = [];
  const client = {
    async request(path, options) {
      calls.push({ path, options });
      if (calls.length === 1) throw new SyncHttpError('服务暂不可用', 503);
      return { ok: true };
    },
  };
  const delays = [];

  const result = await requestWithRetry(client, '/sync/push', {
    method: 'POST', body: { changes: [change] },
  }, { wait: async (milliseconds) => delays.push(milliseconds) });

  assert.deepEqual(result, { ok: true });
  assert.deepEqual(delays, [400]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.body.changes[0].change_id, 'stable-change-id');
  assert.equal(calls[1].options.body.changes[0].change_id, 'stable-change-id');
});

test('does not retry revoked or invalid requests', async () => {
  let attempts = 0;
  const client = {
    async request() {
      attempts += 1;
      throw new SyncHttpError('设备凭据已撤销', 401);
    },
  };

  await assert.rejects(requestWithRetry(client, '/sync/pull'), /撤销/);
  assert.equal(attempts, 1);
});

test('cancels the bounded backoff wait when the caller leaves the pairing screen', async () => {
  const controller = new AbortController();
  let attempts = 0;
  const client = {
    async request() {
      attempts += 1;
      throw new Error('java.net.ConnectException: failed to connect');
    },
  };
  const pending = requestWithRetry(client, '/sync/pull', {}, {
    signal: controller.signal,
    wait: async (_milliseconds, signal) => {
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        controller.abort();
      });
    },
  });

  await assert.rejects(pending, /aborted/);
  assert.equal(attempts, 1);
});

test('recovers changes left in sending state after process termination', async () => {
  const repository = createRepository({
    outbox: [{
      change_id: 'interrupted-change', device_id: 'phone-1', entity_type: 'profile',
      entity_id: 'personal', base_revision: 0, snapshot: { buffer: 15 }, deleted: false,
      status: 'sending',
    }],
  });
  const client = createClient([
    { results: [{ status: 'applied', change_id: 'interrupted-change', revision: 1 }] },
    { changes: [], next_cursor: 2, has_more: false },
  ]);

  await synchronize(repository, client, credentials);

  assert.deepEqual(repository.state.calls[0], ['recover-sending']);
  assert.equal(client.calls[0].path, '/sync/push');
  assert.equal(repository.state.outbox.length, 0);
});
