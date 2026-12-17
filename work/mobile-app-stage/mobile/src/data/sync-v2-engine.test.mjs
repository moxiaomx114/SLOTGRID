import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { mergePendingEnvelope, preserveLocalEventCredential, redactUnifiedEventPayload } from './sync-v2-pure.ts';
import { resolveSyncV2Conflict, synchronizeV2 } from './sync-v2-engine.ts';
import { SyncHttpError } from './sync-engine.ts';

const shim = (source) => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true });
const sqliteHooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/v2-store.ts')) {
      if (specifier === './database') return shim(
        'export const getDatabase = () => globalThis.v2TestConnection; '
          + 'export async function runInTransaction(db, operation) { await db.execAsync("BEGIN IMMEDIATE"); '
          + 'try { const value=await operation(); await db.execAsync("COMMIT"); return value; } '
          + 'catch (error) { await db.execAsync("ROLLBACK"); throw error; } }',
      );
      if (specifier === './repository') return shim(
        'export async function loadClientState(key) { const row = await globalThis.v2TestConnection.getFirstAsync("SELECT value FROM client_state WHERE key=?", key); return row ? JSON.parse(row.value) : null; } '
          + 'export async function saveClientState(key, value, db=globalThis.v2TestConnection) { await db.runAsync("INSERT INTO client_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, JSON.stringify(value)); }',
      );
    }
    if (context.parentURL?.endsWith('/sync-v2-store.ts') && specifier === './database.ts') {
      return shim(
        'export const getDatabase = () => globalThis.v2TestConnection; '
          + 'export async function runInTransaction(db, operation) { await db.execAsync("BEGIN IMMEDIATE"); '
          + 'try { const value=await operation(); await db.execAsync("COMMIT"); return value; } '
          + 'catch (error) { await db.execAsync("ROLLBACK"); throw error; } }',
      );
    }
    if (context.parentURL?.endsWith('/sync-client.ts') && specifier === 'expo-secure-store') {
      return shim('export const getItemAsync = async () => null; export const setItemAsync = async () => {}; export const deleteItemAsync = async () => {};');
    }
    if (context.parentURL?.endsWith('/sync-client.ts') && specifier === 'lan-pinned-fetch') {
      return shim('export const pinnedRequest = async () => ({ status: 200, body: "{}", headers: {} });');
    }
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const { SqliteSyncV2Store } = await import('./sync-v2-store.ts');
const v2Data = await import('./v2-store.ts');
const { fetchHealthCapabilities, pullSyncV2, pushSyncV2, resolveConflictV2 } = await import('./sync-client.ts');
const {
  createSyncV2Api,
  listHistoryV2,
  pushSyncV2: pushSyncV2WithLww,
  rollbackHistoryV2,
  waitSyncV2,
} = await import('./sync-v2-api.ts');
sqliteHooks.deregister();

function envelope(changeId, entityType, entityId, payload, baseRevision = 0) {
  return {
    schemaVersion: 2, changeId, entityType, entityId, campusId: 'north',
    baseRevision, revision: baseRevision + 1, deleted: false,
    updatedAt: '2026-12-10T08:00:00.000Z', payload,
  };
}

function createStore(overrides = {}) {
  const state = {
    bootstrapped: true,
    cursor: 5,
    authorization: { authorizationRevision: 1, allowL2Samples: false, allowL3Memory: false },
    outbox: [],
    applied: [],
    conflicts: [],
    proposalReceipts: [],
    entities: new Map(),
    ...overrides,
  };
  return {
    state,
    async isBootstrapped() { return state.bootstrapped; },
    async getCursor() { return state.cursor; },
    async getAuthorization() { return state.authorization; },
    async saveAuthorization(value) { state.authorization = value; },
    async applySnapshot(entities, cursor) {
      for (const entity of entities) state.entities.set(`${entity.entityType}:${entity.entityId}`, entity);
      state.cursor = cursor;
      state.bootstrapped = true;
    },
    async beginSending() { return state.outbox.map((item) => item.envelope); },
    async restorePending(changeId) { state.applied.push(['restore', changeId]); },
    async acknowledgeChange(changeId, revision) { state.applied.push(['ack', changeId, revision]); },
    async savePushConflict(change, receipt) { state.conflicts.push({ change, receipt }); },
    async applyRemotePage(changes, cursor) {
      for (const change of changes) state.entities.set(`${change.envelope.entityType}:${change.envelope.entityId}`, change.envelope);
      state.cursor = cursor;
    },
    async getDeviceAppliedRevisions() { return [{ entityType: 'course_catalog', entityId: 'north', deviceAppliedRevision: 1 }]; },
    async listProposalReceipts() { return [{ runId: 'run-1', proposalId: 'proposal-1', status: 'accepted' }]; },
    async saveConflictEntity(entity) { state.entities.set(`${entity.entityType}:${entity.entityId}`, entity); },
    async saveProposalReceipt(deviceId, receipt) { state.proposalReceipts.push({ deviceId, ...receipt }); },
    async clearConflict(conflictId) { state.conflicts = state.conflicts.filter((item) => item.conflictId !== conflictId); },
    ...overrides.methods,
  };
}

function createSqliteStore() {
  const connection = new DatabaseSync(':memory:');
  connection.exec(`
    CREATE TABLE client_state(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE drafts(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    CREATE TABLE events(id TEXT PRIMARY KEY,category TEXT,completed INTEGER,deadline_iso TEXT,updated_at TEXT NOT NULL,snapshot_json TEXT);
    CREATE TABLE scheduled_blocks(id TEXT PRIMARY KEY,event_id TEXT,date TEXT,start_min INTEGER,end_min INTEGER,status TEXT,updated_at TEXT NOT NULL,snapshot_json TEXT);
    CREATE TABLE episodic_samples(id TEXT PRIMARY KEY,kind TEXT,campus_id TEXT,mobility_id TEXT,expected_min INTEGER,actual_min INTEGER,is_incident INTEGER,is_outlier INTEGER,recorded_at TEXT,snapshot_json TEXT);
    CREATE TABLE v2_entities(entity_type TEXT,entity_id TEXT,revision INTEGER,snapshot_json TEXT,deleted INTEGER,updated_at TEXT,PRIMARY KEY(entity_type,entity_id));
    CREATE TABLE v2_outbox(change_id TEXT PRIMARY KEY,entity_type TEXT,entity_id TEXT,base_revision INTEGER,envelope_json TEXT,status TEXT,created_at TEXT);
    CREATE TABLE v2_conflicts(conflict_id TEXT PRIMARY KEY,entity_type TEXT,entity_id TEXT,conflict_json TEXT,updated_at TEXT);
    CREATE TABLE v2_applied_change_ids(change_id TEXT PRIMARY KEY,applied_at TEXT);
    CREATE TABLE v2_cursor(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    CREATE TABLE v2_authorization(key TEXT PRIMARY KEY,authorization_revision INTEGER,allow_l2_samples INTEGER,allow_l3_memory INTEGER,updated_at TEXT);
    CREATE TABLE v2_device_applied_revisions(entity_type TEXT,entity_id TEXT,device_applied_revision INTEGER,applied_at TEXT,PRIMARY KEY(entity_type,entity_id));
    CREATE TABLE v2_proposal_receipts(device_id TEXT,run_id TEXT,proposal_id TEXT,status TEXT,request_hash TEXT,receipt_json TEXT,created_at TEXT,UNIQUE(device_id,run_id,proposal_id,status));
  `);
  const adapter = {
    execAsync(sql) { connection.exec(sql); },
    runAsync(sql, ...params) { return connection.prepare(sql).run(...params); },
    getFirstAsync(sql, ...params) { return connection.prepare(sql).get(...params) ?? null; },
    getAllAsync(sql, ...params) { return connection.prepare(sql).all(...params); },
  };
  return { connection, store: new SqliteSyncV2Store(adapter) };
}

test('pending in-memory edits merge until the SQLite outbox rotates the persisted changeId', () => {
  const original = envelope('pending-1', 'day_override', 'override-1', { date: '2026-12-10' });
  const merged = mergePendingEnvelope(original, {
    campusId: 'north', deleted: false, payload: { date: '2026-12-11' }, updatedAt: '2026-12-10T09:00:00Z',
  });
  assert.equal(merged.changeId, original.changeId);
  assert.equal(merged.payload.date, '2026-12-11');
  const frozen = envelope('sending-1', 'day_override', 'override-1', { date: '2026-12-10' });
  assert.deepEqual(frozen, envelope('sending-1', 'day_override', 'override-1', { date: '2026-12-10' }));
});

test('unified event outbox redacts credentials while remote merges preserve local credentials', () => {
  const sanitized = redactUnifiedEventPayload({
    id: 'event-1', credential: { code: 'A12345', note: '柜门密码 9988', kind: 'pickup' },
    sourceRef: '取件码 9988',
  });
  assert.deepEqual(sanitized.credential, { code: null, kind: 'pickup' });
  assert.equal(sanitized.sourceRef, null);
  const merged = preserveLocalEventCredential(
    { id: 'event-1', credential: { code: null } },
    { credential: { code: 'A12345', note: '保存在本机' } },
  );
  assert.equal(merged.credential.code, 'A12345');
  assert.equal(merged.credential.note, '保存在本机');
});

test('synchronizeV2 filters L2 and L3 independently and uploads durable receipts', async () => {
  const store = createStore({ outbox: [
    { envelope: envelope('event-change', 'unified_event', 'event-1', { id: 'event-1' }) },
    { envelope: envelope('l2-change', 'episodic_sample', 'sample-1', { id: 'sample-1' }) },
    { envelope: envelope('l3-change', 'l3_memory', 'memory-1', { id: 'memory-1' }) },
    { envelope: envelope('policy-change', 'policy_version', 'policy-1', { status: 'stable' }) },
  ] });
  const calls = [];
  const api = {
    async fetchHealthCapabilities() { return { protocolVersion: 2, capabilities: { syncV2: true } }; },
    async pullSyncV2(options = {}) {
      calls.push(['pull', options]);
      return { mode: 'delta', changes: [], nextCursor: 5, hasMore: false,
        authorization: store.state.authorization, deviceAppliedRevisions: [] };
    },
    async pushSyncV2(body) {
      calls.push(['push', body]);
      return { receipts: body.changes.map((change) => ({ status: 'applied', changeId: change.changeId, revision: 1 })),
        authorization: store.state.authorization };
    },
  };
  const summary = await synchronizeV2(store, api, { deviceId: 'phone-1' });
  const pushed = calls.find(([kind]) => kind === 'push')[1];
  assert.deepEqual(pushed.changes.map((change) => change.changeId), ['event-change']);
  assert.equal(pushed.ackCursor, 5);
  assert.deepEqual(pushed.deviceAppliedRevision, [{ entityType: 'course_catalog', entityId: 'north', deviceAppliedRevision: 1 }]);
  assert.equal(pushed.proposalReceipts[0].proposalId, 'proposal-1');
  assert.equal(summary.pushed, 1);
});

test('synchronizeV2 refreshes authorization snapshots and applies delta cursor once', async () => {
  const store = createStore({ outbox: [
    { envelope: envelope('sample-change', 'episodic_sample', 'sample-1', { id: 'sample-1' }) },
  ] });
  const calls = [];
  const api = {
    async fetchHealthCapabilities() { return { protocolVersion: 2, capabilities: { syncV2: true } }; },
    async pullSyncV2(options = {}) {
      calls.push(['pull', options]);
      if (options.cursor === undefined) {
        return { mode: 'snapshot', entities: [], cursor: 8,
          authorization: { authorizationRevision: 2, allowL2Samples: true, allowL3Memory: false } };
      }
      if (calls.filter(([kind]) => kind === 'pull').length === 1) {
        return { mode: 'delta', changes: [], nextCursor: 5, hasMore: false,
          authorization: { authorizationRevision: 2, allowL2Samples: true, allowL3Memory: false } };
      }
      return { mode: 'delta', changes: [{ cursor: 9, actorDeviceId: 'desktop',
        envelope: envelope('remote-1', 'day_override', 'remote-override', { id: 'remote-override' }) }],
        nextCursor: 9, hasMore: false,
        authorization: { authorizationRevision: 2, allowL2Samples: true, allowL3Memory: false } };
    },
    async pushSyncV2(body) {
      calls.push(['push', body]);
      return { receipts: body.changes.map((change) => ({ status: 'applied', changeId: change.changeId, revision: 1 })),
        authorization: store.state.authorization };
    },
  };
  const summary = await synchronizeV2(store, api, { deviceId: 'phone-1' });
  assert.deepEqual(calls.find(([kind]) => kind === 'push')[1].changes.map((change) => change.changeId), ['sample-change']);
  assert.equal(store.state.authorization.allowL2Samples, true);
  assert.equal(store.state.cursor, 9);
  assert.equal(summary.pulled, 1);
});

test('conflict resolution returns refreshed entity after 409 for reselection', async () => {
  const currentEntity = { ...envelope('latest', 'course_catalog', 'north', { campusId: 'north', termId: 'fall', courses: [] }, 2), revision: 3 };
  const store = createStore();
  const api = {
    async resolveConflictV2() {
      throw new SyncHttpError('revision changed', 409, { currentRevision: 3, currentEntity });
    },
    async pullSyncV2() { throw new Error('details already contain the current entity'); },
  };
  const result = await resolveSyncV2Conflict(store, api, 'conflict-1', {
    expectedRevision: 2, choice: 'apply_incoming',
  });
  assert.equal(result.status, 'conflict');
  assert.equal(result.currentEntity.revision, 3);
  assert.equal(store.state.entities.has('course_catalog:north'), true);
});

test('synchronizeV2 persists returned proposal receipts before surfacing a rejected change', async () => {
  const store = createStore({ outbox: [
    { envelope: envelope('rejected-change', 'unified_event', 'event-1', { id: 'event-1' }) },
  ] });
  const api = {
    async fetchHealthCapabilities() { return { protocolVersion: 2, capabilities: { syncV2: true } }; },
    async pullSyncV2() { return { mode: 'delta', changes: [], nextCursor: 5, hasMore: false }; },
    async pushSyncV2(body) {
      return {
        receipts: [{ clientMutationId: body.changes[0].changeId, status: 'rejected', reason: '事件字段不符合桌面端规则。' }],
        proposalReceipts: [{ runId: 'run-2', proposalId: 'proposal-2', status: 'rejected' }],
      };
    },
  };
  await assert.rejects(() => synchronizeV2(store, api, { deviceId: 'phone-1' }), /事件字段不符合桌面端规则。/);
  assert.deepEqual(store.state.proposalReceipts, [{ deviceId: 'phone-1', runId: 'run-2', proposalId: 'proposal-2', status: 'rejected' }]);
  assert.deepEqual(store.state.applied, [['restore', 'rejected-change']]);
});

test('V2 conflict resolver submits each supported decision and clears the local conflict', async () => {
  const store = createStore({ conflicts: [{ conflictId: 'conflict-1' }] });
  const requests = [];
  const api = {
    async resolveConflictV2(conflictId, body) { requests.push({ conflictId, body }); return { status: 'resolved' }; },
  };
  for (const choice of ['keep_current', 'apply_incoming', 'use_merged']) {
    await resolveSyncV2Conflict(store, api, 'conflict-1', {
      expectedRevision: 3, choice, ...(choice === 'use_merged' ? { mergedPayload: { title: '人工合并' } } : {}),
    });
  }
  assert.deepEqual(requests.map(({ body }) => body.choice), ['keep_current', 'apply_incoming', 'use_merged']);
  assert.deepEqual(requests[2].body.mergedPayload, { title: '人工合并' });
  assert.deepEqual(store.state.conflicts, []);
});

test('SQLite proposal receipts are durable and update the matching local proposal state', async () => {
  const { connection, store } = createSqliteStore();
  try {
    connection.prepare('INSERT INTO client_state(key,value) VALUES(?,?)').run('sg_v2_evolution_proposals', JSON.stringify([
      { id: 'proposal-3', status: 'pending' }, { id: 'proposal-other', status: 'pending' },
    ]));
    const receipt = { runId: 'run-3', proposalId: 'proposal-3', status: 'rejected' };
    await store.saveProposalReceipt('phone-1', receipt);
    assert.deepEqual(await store.listProposalReceipts(), [receipt]);
    const proposals = JSON.parse(connection.prepare("SELECT value FROM client_state WHERE key='sg_v2_evolution_proposals'").get().value);
    assert.equal(proposals.find((proposal) => proposal.id === 'proposal-3').status, 'rejected');
    assert.equal(proposals.find((proposal) => proposal.id === 'proposal-other').status, 'pending');
  } finally {
    connection.close();
  }
});

test('V2 initial migration imports existing business data once and redacts event credentials', async () => {
  const { connection, store } = createSqliteStore();
  try {
    const putState = connection.prepare('INSERT INTO client_state(key,value) VALUES(?,?)');
    putState.run('sg_v2_campuses', JSON.stringify([{ id: 'north', name: '北区' }]));
    putState.run('sg_v2_day_overrides', JSON.stringify([{ id: 'override-1', campusId: 'north', date: '2026-12-13' }]));
    putState.run('sg_v2_rest_rules', JSON.stringify({ pressure: 'relaxed', lunchStart: '12:00', lunchEnd: '13:00', quietStart: '22:00', quietEnd: '06:00', maxConsecutiveBlocks: 2, weekdays: [1, 2] }));
    putState.run('sg_v2_l3_memories', JSON.stringify([{ id: 'memory-1', scope: 'PLANNER', topicKey: 'breaks', text: '安排休息', updatedAt: '2026-12-12T08:00:00Z' }]));
    connection.prepare('INSERT INTO v2_authorization(key,authorization_revision,allow_l2_samples,allow_l3_memory,updated_at) VALUES(?,?,?,?,?)').run(
      'device', 2, 1, 1, '2026-12-12T08:00:00Z');
    connection.prepare('INSERT INTO drafts(key,value,updated_at) VALUES(?,?,?)').run(
      'course-catalog-north', JSON.stringify([{ title: '数学', weekdays: [1], valid_from: '2026-09-01', valid_to: '2027-01-15', time: 480, end_time: 525, place: '一教' }]), '2026-12-12T08:00:00Z');
    const event = { id: 'event-1', campusId: 'north', category: 'errand', title: '取件', credential: { code: '9988' }, sourceRef: '取件码 9988', updatedAt: '2026-12-12T08:01:00Z' };
    connection.prepare('INSERT INTO events(id,category,completed,deadline_iso,updated_at,snapshot_json) VALUES(?,?,?,?,?,?)').run(
      event.id, event.category, 0, null, event.updatedAt, JSON.stringify(event));
    const block = { id: 'block-1', eventId: 'event-1', campusId: 'north', date: '2026-12-13', startMin: 480, endMin: 525, status: 'planned', updatedAt: event.updatedAt };
    connection.prepare('INSERT INTO scheduled_blocks(id,event_id,date,start_min,end_min,status,updated_at,snapshot_json) VALUES(?,?,?,?,?,?,?,?)').run(
      block.id, block.eventId, block.date, block.startMin, block.endMin, block.status, block.updatedAt, JSON.stringify(block));
    const sample = { id: 'sample-1', kind: 'travel', campusId: 'north', mobilityId: 'walk', expectedMin: 10, actualMin: 12,
      isIncident: false, isOutlier: false, recordedAt: '2026-12-12T08:02:00Z' };
    connection.prepare('INSERT INTO episodic_samples(id,kind,campus_id,mobility_id,expected_min,actual_min,is_incident,is_outlier,recorded_at,snapshot_json) VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      sample.id, sample.kind, sample.campusId, sample.mobilityId, sample.expectedMin, sample.actualMin, 0, 0, sample.recordedAt, JSON.stringify(sample));

    const firstMigration = await store.migrateLocalBusinessData();
    const secondMigration = await store.migrateLocalBusinessData();
    assert.equal(firstMigration, 8);
    assert.equal(secondMigration, 0);
    assert.equal(connection.prepare('SELECT COUNT(*) AS count FROM v2_outbox').get().count, 8);
    assert.equal(connection.prepare("SELECT COUNT(*) AS count FROM v2_outbox WHERE entity_type IN ('episodic_sample','l3_memory')").get().count, 2);
    const queuedEvent = JSON.parse(connection.prepare("SELECT envelope_json FROM v2_outbox WHERE entity_type='unified_event'").get().envelope_json);
    assert.equal(queuedEvent.payload.credential.code, null);
    assert.equal(queuedEvent.payload.sourceRef, null);
  } finally {
    connection.close();
  }
});

test('V2 snapshot atomically writes campus, catalog, event, block, override, and rest rules to business storage', async () => {
  const { connection, store } = createSqliteStore();
  try {
    const stamp = '2026-12-12T09:00:00.000Z';
    await store.applySnapshot([
      envelope('campus-1', 'campus_v2', 'north', { id: 'north', name: '北区' }),
      envelope('catalog-1', 'course_catalog', 'north', { campusId: 'north', termId: 'fall', courses: [{ courseId: 'c-1', title: '数学' }] }),
      envelope('event-1', 'unified_event', 'event-1', { id: 'event-1', campusId: 'north', category: 'errand', title: '交报告', completed: false, updatedAt: stamp }),
      envelope('block-1', 'scheduled_block', 'block-1', { id: 'block-1', eventId: 'event-1', campusId: 'north', date: '2026-12-13', startMin: 480, endMin: 525, status: 'planned' }),
      envelope('override-1', 'day_override', 'override-1', { id: 'override-1', campusId: 'north', date: '2026-12-13', kind: 'closed' }),
      envelope('rules-1', 'rest_rules', 'global', { id: 'global', pressure: 'relaxed', lunchStart: '12:10', lunchEnd: '13:10', quietStart: '22:20', quietEnd: '06:40', maxConsecutiveBlocks: 2, maxChunkMin: 40, weekdays: [1, 3, 5] }),
    ].map((item) => ({ ...item, updatedAt: stamp })), 42);
    assert.equal(connection.prepare('SELECT COUNT(*) AS count FROM events').get().count, 1);
    assert.equal(connection.prepare('SELECT COUNT(*) AS count FROM scheduled_blocks').get().count, 1);
    const storedBlock = connection.prepare('SELECT updated_at,snapshot_json FROM scheduled_blocks WHERE id=?').get('block-1');
    assert.equal(storedBlock.updated_at, stamp);
    assert.equal(JSON.parse(storedBlock.snapshot_json).updatedAt, stamp);
    assert.equal(connection.prepare("SELECT value FROM drafts WHERE key='course-catalog-custom:v2-north'").get().value, JSON.stringify([{ courseId: 'c-1', title: '数学' }]));
    assert.deepEqual(JSON.parse(connection.prepare("SELECT value FROM client_state WHERE key='sg_v2_campuses'").get().value).map((campus) => campus.id), ['north']);
    assert.equal(JSON.parse(connection.prepare("SELECT value FROM client_state WHERE key='sg_v2_day_overrides'").get().value)[0].id, 'override-1');
    assert.deepEqual(JSON.parse(connection.prepare("SELECT value FROM client_state WHERE key='sg_v2_rest_rules'").get().value), {
      pressure: 'relaxed', lunchStart: '12:10', lunchEnd: '13:10', quietStart: '22:20', quietEnd: '06:40', maxConsecutiveBlocks: 2, maxChunkMin: 40, weekdays: [1, 3, 5],
    });
    assert.equal(await store.getCursor(), 42);
    assert.equal(await store.isBootstrapped(), true);
  } finally {
    connection.close();
  }
});

test('SQLite outbox coalesces pending edits and freezes a sending envelope', async () => {
  const { connection, store } = createSqliteStore();
  try {
    const first = await store.enqueueChange({ entityType: 'day_override', entityId: 'override-1', campusId: 'north',
      payload: { date: '2026-12-10' }, updatedAt: '2026-12-10T08:00:00Z' });
    const merged = await store.enqueueChange({ entityType: 'day_override', entityId: 'override-1', campusId: 'north',
      payload: { date: '2026-12-11' }, updatedAt: '2026-12-10T08:05:00Z' });
    assert.notEqual(merged.changeId, first.changeId);
    assert.equal(merged.payload.date, '2026-12-11');
    const persisted = connection.prepare('SELECT change_id,envelope_json FROM v2_outbox WHERE entity_type=? AND entity_id=?').get('day_override', 'override-1');
    assert.equal(persisted.change_id, merged.changeId);
    assert.equal(JSON.parse(persisted.envelope_json).changeId, merged.changeId);
    assert.equal(connection.prepare('SELECT 1 FROM v2_outbox WHERE change_id=?').get(first.changeId), undefined);
    const sending = await store.beginSending({ authorizationRevision: 1, allowL2Samples: false, allowL3Memory: false });
    const editedAgain = await store.enqueueChange({ entityType: 'day_override', entityId: 'override-1', campusId: 'north',
      payload: { date: '2026-12-12' }, updatedAt: '2026-12-10T08:10:00Z' });
    assert.notEqual(editedAgain.changeId, merged.changeId);
    assert.equal(sending[0].payload.date, '2026-12-11');
    assert.equal((await store.beginSending({ authorizationRevision: 1, allowL2Samples: false, allowL3Memory: false })).length, 1);
    await store.acknowledgeChange(merged.changeId, 1);
    const nextSending = await store.beginSending({ authorizationRevision: 1, allowL2Samples: false, allowL3Memory: false });
    assert.equal(nextSending[0].baseRevision, 1);
    assert.equal(nextSending[0].payload.date, '2026-12-12');
  } finally {
    connection.close();
  }
});

test('SQLite storage gates L2 and L3 separately and preserves credentials on remote event merge', async () => {
  const { connection, store } = createSqliteStore();
  try {
    assert.equal(await store.enqueueChange({ entityType: 'episodic_sample', entityId: 'sample-1', campusId: 'north', payload: { id: 'sample-1' } }), null);
    assert.equal(await store.enqueueChange({ entityType: 'l3_memory', entityId: 'memory-1', campusId: null, payload: { id: 'memory-1' } }), null);
    await store.saveAuthorization({ authorizationRevision: 2, allowL2Samples: true, allowL3Memory: false });
    const sample = await store.enqueueChange({ entityType: 'episodic_sample', entityId: 'sample-1', campusId: 'north', payload: { id: 'sample-1' } });
    assert.equal(sample.entityType, 'episodic_sample');
    assert.equal(await store.enqueueChange({ entityType: 'l3_memory', entityId: 'memory-1', campusId: null, payload: { id: 'memory-1' } }), null);
    await assert.rejects(() => store.enqueueChange({ entityType: 'policy_version', entityId: 'policy-1', campusId: null, payload: { status: 'stable' } }), /只读/);

    await store.enqueueChange({ entityType: 'unified_event', entityId: 'event-1', campusId: 'north',
      payload: { id: 'event-1', credential: { code: 'A12345', note: 'local only' }, sourceRef: 'safe-ref' } });
    const outbox = connection.prepare("SELECT envelope_json FROM v2_outbox WHERE entity_type='unified_event'").get();
    const sanitized = JSON.parse(outbox.envelope_json);
    assert.equal(sanitized.payload.credential.code, null);
    assert.equal(Object.hasOwn(sanitized.payload.credential, 'note'), false);
    await store.applyRemotePage([{ cursor: 1, actorDeviceId: 'desktop', envelope: envelope('remote-event', 'unified_event', 'event-1', {
      id: 'event-1', credential: { code: null }, sourceRef: 'remote-safe',
    }) }], 1, 'phone-1');
    const local = await store.getEntity('unified_event', 'event-1');
    assert.equal(local.payload.credential.code, 'A12345');
    assert.equal(local.payload.credential.note, 'local only');
    assert.equal(await store.getCursor(), 1);
  } finally {
    connection.close();
  }
});

test('SQLite acknowledgements suppress service echoes and persist stable course IDs', async () => {
  const { connection, store } = createSqliteStore();
  try {
    const event = await store.enqueueChange({ entityType: 'unified_event', entityId: 'echo-event', campusId: 'north',
      payload: { id: 'echo-event', title: '本机标题', credential: { code: 'PICKUP' } } });
    await store.beginSending({ authorizationRevision: 1, allowL2Samples: false, allowL3Memory: false });
    await store.acknowledgeChange(event.changeId, 1);
    await store.applyRemotePage([{ cursor: 1, actorDeviceId: 'phone-1', envelope: {
      ...event, revision: 1, payload: { id: 'echo-event', title: '服务器回声', credential: { code: null } },
    } }], 1, 'phone-1');
    const storedEvent = await store.getEntity('unified_event', 'echo-event');
    assert.equal(storedEvent.payload.title, '本机标题');
    assert.equal(storedEvent.payload.credential.code, 'PICKUP');

    const catalog = await store.enqueueChange({ entityType: 'course_catalog', entityId: 'north', campusId: 'north',
      payload: { campusId: 'north', termId: 'fall', courses: [{ title: '数学', weekdays: [1],
        valid_from: '2026-09-01', valid_to: '2027-01-01', time: 480, end_time: 525, place: '一教' }] } });
    assert.match(catalog.payload.courses[0].courseId, /^course-[0-9a-f]{16}$/);
    assert.deepEqual(await store.getDeviceAppliedRevisions(), [{
      entityType: 'unified_event', entityId: 'echo-event', deviceAppliedRevision: 1, appliedAt: (await store.getDeviceAppliedRevisions())[0].appliedAt,
    }]);
  } finally {
    connection.close();
  }
});

test('V2 client methods use injectable fetch with Bearer auth and camelCase routes', async () => {
  const requests = [];
  const credentials = {
    deviceId: 'phone-1', token: 'paired-token', baseUrl: 'https://127.0.0.1:8765',
    fingerprintSha256: 'a'.repeat(64),
  };
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    return Response.json({ ok: true }, { status: 200 });
  };
  await fetchHealthCapabilities(credentials, fetchImpl);
  await pullSyncV2(credentials, { cursor: 12, limit: 50, fetchImpl });
  await pushSyncV2(credentials, { schemaVersion: 2, changes: [] }, { fetchImpl });
  await resolveConflictV2(credentials, 'conflict/1', { expectedRevision: 3, choice: 'keep_current' }, { fetchImpl });
  assert.equal(requests[0].url, 'https://127.0.0.1:8765/health');
  assert.equal(requests[1].url, 'https://127.0.0.1:8765/api/v2/sync?cursor=12&limit=50');
  assert.equal(requests[2].url, 'https://127.0.0.1:8765/api/v2/sync');
  assert.equal(requests[3].url, 'https://127.0.0.1:8765/api/v2/conflicts/conflict%2F1');
  assert.ok(requests.every(({ init }) => init.headers.Authorization === 'Bearer paired-token'));
  assert.equal(requests[3].init.method, 'PATCH');
  assert.deepEqual(JSON.parse(requests[2].init.body), { schemaVersion: 2, changes: [] });
});

test('synchronizeV2 sends conflictStrategy lww and sync-v2-api covers wait, history, and rollback', async () => {
  const store = createStore({ outbox: [
    { envelope: envelope('event-lww', 'unified_event', 'event-lww', { id: 'event-lww' }) },
  ] });
  const pushBodies = [];
  const engineApi = {
    async fetchHealthCapabilities() { return { protocolVersion: 2, capabilities: { syncV2: true } }; },
    async pullSyncV2() {
      return { mode: 'delta', changes: [], nextCursor: 5, hasMore: false, authorization: store.state.authorization };
    },
    async pushSyncV2(body) {
      pushBodies.push(body);
      return {
        receipts: body.changes.map((change) => ({ status: 'applied', changeId: change.changeId, revision: 2 })),
        authorization: store.state.authorization,
      };
    },
  };
  await synchronizeV2(store, engineApi, { deviceId: 'phone-1' });
  assert.equal(pushBodies[0].conflictStrategy, 'lww');

  const requests = [];
  const credentials = {
    deviceId: 'phone-1', token: 'paired-token', baseUrl: 'https://127.0.0.1:8765',
    fingerprintSha256: 'a'.repeat(64),
  };
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    if (String(url).includes('/api/v2/sync/wait')) return Response.json({ changed: true, cursor: 9 });
    if (String(url).includes('/api/v2/history/') && String(url).endsWith('/rollback')) {
      return Response.json({ status: 'applied', entityType: 'campus_v2', entityId: 'jlu_south', revision: 4, historyId: 'hist-1', cursor: 10 });
    }
    if (String(url).includes('/api/v2/history')) {
      return Response.json({ items: [{ historyId: 'hist-1', seq: 10, entityType: 'campus_v2', entityId: 'jlu_south', canRollback: true }] });
    }
    return Response.json({ receipts: [] });
  };
  const api = createSyncV2Api(credentials, fetchImpl);
  await api.pushSyncV2({ schemaVersion: 2, changes: [] });
  const waitRes = await waitSyncV2(credentials, 5, 25, { fetchImpl });
  const historyRes = await listHistoryV2(credentials, { limit: 20, entityType: 'campus_v2', entityId: 'jlu_south', fetchImpl });
  const rollbackRes = await rollbackHistoryV2(credentials, 'hist/1', { fetchImpl });
  assert.equal(JSON.parse(requests[0].init.body).conflictStrategy, 'lww');
  assert.equal(requests[1].url, 'https://127.0.0.1:8765/api/v2/sync/wait?cursor=5&timeout=25');
  assert.deepEqual(waitRes, { changed: true, cursor: 9 });
  assert.equal(requests[2].url, 'https://127.0.0.1:8765/api/v2/history?limit=20&entityType=campus_v2&entityId=jlu_south');
  assert.equal(historyRes.items[0].historyId, 'hist-1');
  assert.equal(requests[3].url, 'https://127.0.0.1:8765/api/v2/history/hist%2F1/rollback');
  assert.equal(requests[3].init.method, 'POST');
  assert.equal(rollbackRes.status, 'applied');

  await pushSyncV2WithLww(credentials, { schemaVersion: 2, changes: [] }, { fetchImpl });
  assert.equal(JSON.parse(requests[4].init.body).conflictStrategy, 'lww');

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(() => waitSyncV2(credentials, 5, 25, { signal: aborted.signal }), (err) => err.name === 'AbortError');
});
