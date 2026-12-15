import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, afterEach, test } from 'node:test';

// Replace the native connection and unused repository at the Node boundary.
const shim = (source) => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true });
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/v2-store.ts')) {
      if (specifier === './database') return shim(
        'export const getDatabase = () => globalThis.episodicTestConnection; '
        + 'export async function runInTransaction(db, operation) { await db.execAsync("BEGIN IMMEDIATE"); '
        + 'try { const value=await operation(); await db.execAsync("COMMIT"); return value; } '
        + 'catch (error) { await db.execAsync("ROLLBACK"); throw error; } }',
      );
      if (specifier === './repository') return shim(
        'export async function loadClientState(key, db=globalThis.episodicTestConnection) { '
        + 'const row=await db.getFirstAsync("SELECT value FROM client_state WHERE key=?", key); '
        + 'return row ? JSON.parse(row.value) : null; } '
        + 'export async function saveClientState(key, value, db=globalThis.episodicTestConnection) { '
        + 'await db.runAsync("INSERT INTO client_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, JSON.stringify(value)); }',
      );
    }
    if (context.parentURL?.endsWith('/sync-v2-store.ts') && specifier === './database.ts') return shim(
      'export const getDatabase = () => globalThis.episodicTestConnection; '
        + 'export const runInTransaction = (_db, operation) => operation();',
    );
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const store = await import('./v2-store.ts');
const { SqliteSyncV2Store } = await import('./sync-v2-store.ts');
hooks.deregister();

let db;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE episodic_samples (id TEXT PRIMARY KEY, campus_id TEXT, is_incident INTEGER, is_outlier INTEGER)');
  db.exec('CREATE TABLE client_state (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE drafts (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  db.exec('CREATE TABLE events (id TEXT PRIMARY KEY, category TEXT, completed INTEGER, deadline_iso TEXT, updated_at TEXT NOT NULL, snapshot_json TEXT)');
  db.exec('CREATE TABLE scheduled_blocks (id TEXT PRIMARY KEY, event_id TEXT, date TEXT, start_min INTEGER, end_min INTEGER, status TEXT, updated_at TEXT NOT NULL, snapshot_json TEXT)');
  db.exec('CREATE TABLE custom_phrases (id TEXT PRIMARY KEY,kind TEXT,text TEXT,builtin INTEGER,deleted INTEGER,created_at TEXT)');
  db.exec('CREATE TABLE v2_authorization (key TEXT PRIMARY KEY,authorization_revision INTEGER,allow_l2_samples INTEGER,allow_l3_memory INTEGER,updated_at TEXT)');
  db.exec('CREATE TABLE v2_entities (entity_type TEXT,entity_id TEXT,revision INTEGER,snapshot_json TEXT,deleted INTEGER,updated_at TEXT,PRIMARY KEY(entity_type,entity_id))');
  db.exec('CREATE TABLE v2_outbox (change_id TEXT PRIMARY KEY,entity_type TEXT,entity_id TEXT,base_revision INTEGER,envelope_json TEXT,status TEXT,created_at TEXT)');
  db.exec('CREATE TABLE v2_cursor (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  db.exec('CREATE TABLE v2_applied_change_ids (change_id TEXT PRIMARY KEY, applied_at TEXT)');
  db.exec('CREATE TABLE v2_device_applied_revisions (entity_type TEXT,entity_id TEXT,device_applied_revision INTEGER,applied_at TEXT,PRIMARY KEY(entity_type,entity_id))');
  db.exec('CREATE TABLE v2_proposal_receipts (device_id TEXT,run_id TEXT,proposal_id TEXT,status TEXT,request_hash TEXT,receipt_json TEXT,created_at TEXT,UNIQUE(device_id,run_id,proposal_id,status))');
  db.exec('CREATE TABLE v2_conflicts (conflict_id TEXT PRIMARY KEY,entity_type TEXT,entity_id TEXT,conflict_json TEXT,updated_at TEXT)');
  const insert = db.prepare('INSERT INTO episodic_samples VALUES (?, ?, ?, ?)');
  insert.run('valid-a', 'a', 0, 0);
  insert.run('incident-a', 'a', 1, 0);
  insert.run('outlier-a', 'a', 0, 1);
  insert.run('valid-b', 'b', 0, 0);
  insert.run('outlier-b', 'b', 0, 1);
  globalThis.episodicTestConnection = {
    execAsync: (sql) => db.exec(sql),
    runAsync: (sql, ...params) => db.prepare(sql).run(...params),
    getFirstAsync: (sql, ...params) => db.prepare(sql).get(...params) ?? null,
    getAllAsync: (sql, ...params) => db.prepare(sql).all(...params),
  };
});
afterEach(() => {
  delete globalThis.episodicTestConnection;
  db.close();
});

const remaining = () => db.prepare('SELECT id FROM episodic_samples ORDER BY id').all().map(({ id }) => id);

test('deleteEpisodicSample deletes the requested ID once', async () => {
  assert.equal(await store.deleteEpisodicSample('incident-a'), true);
  assert.equal(await store.deleteEpisodicSample('incident-a'), false);
  assert.deepEqual(remaining(), ['outlier-a', 'outlier-b', 'valid-a', 'valid-b']);
});

test('clearEpisodicSamples preserves valid rows and respects the selected campus', async () => {
  assert.equal(await store.clearEpisodicSamples({ campusId: 'a', onlyExcluded: true }), 2);
  assert.deepEqual(remaining(), ['outlier-b', 'valid-a', 'valid-b']);
  assert.equal(await store.clearEpisodicSamples({ onlyExcluded: true }), 1);
  assert.deepEqual(remaining(), ['valid-a', 'valid-b']);
  assert.equal(await store.clearEpisodicSamples({ campusId: 'a' }), 1);
  assert.deepEqual(remaining(), ['valid-b']);
  assert.equal(await store.clearEpisodicSamples(), 1);
});

test('business event and rest-rule writes enqueue V2 changes with the local write', async () => {
  const event = {
    id: 'event-v2', category: 'errand', completed: false, title: '提交报告',
    deadlineIso: '2026-12-13T12:00:00.000Z', updatedAt: '2026-12-12T08:00:00.000Z', campusId: 'north',
  };
  await store.upsertEvent(event);
  const eventRow = db.prepare('SELECT snapshot_json FROM events WHERE id=?').get(event.id);
  assert.deepEqual(JSON.parse(eventRow.snapshot_json), event);
  const eventChange = db.prepare("SELECT envelope_json FROM v2_outbox WHERE entity_type='unified_event'").get();
  assert.equal(JSON.parse(eventChange.envelope_json).entityId, event.id);

  const rules = {
    pressure: 'relaxed', lunchStart: '12:10', lunchEnd: '13:20', quietStart: '22:30', quietEnd: '06:45',
    maxConsecutiveBlocks: 2, maxChunkMin: 45, weekdays: [1, 3, 5],
  };
  await store.saveRestRules(rules);
  const storedRules = db.prepare("SELECT value FROM client_state WHERE key='sg_v2_rest_rules'").get();
  assert.deepEqual(JSON.parse(storedRules.value), rules);
  const rulesChange = db.prepare("SELECT envelope_json FROM v2_outbox WHERE entity_type='rest_rules'").get();
  assert.deepEqual(JSON.parse(rulesChange.envelope_json).payload, { ...rules, id: 'global' });

  const campus = { id: 'north', name: '北区', updatedAt: '2026-12-12T08:05:00.000Z' };
  await store.saveCampusesV2([campus]);
  await store.saveDayOverrides([{ id: 'override-1', campusId: 'north', date: '2026-12-13', kind: 'closed' }]);
  await store.upsertScheduledBlock({
    id: 'block-1', eventId: event.id, campusId: 'north', date: '2026-12-13', startMin: 480,
    endMin: 525, status: 'planned', updatedAt: '2026-12-12T08:06:00.000Z',
  });
  assert.deepEqual(db.prepare('SELECT entity_type FROM v2_outbox ORDER BY entity_type').all().map(({ entity_type }) => entity_type), [
    'campus_v2', 'day_override', 'rest_rules', 'scheduled_block', 'unified_event',
  ]);
});

test('scheduled block snapshots recover updatedAt from the column before replacement', async () => {
  const updatedAt = '2026-12-12T08:06:00.000Z';
  db.prepare('INSERT INTO scheduled_blocks(id,event_id,date,start_min,end_min,status,updated_at,snapshot_json) VALUES(?,?,?,?,?,?,?,?)').run(
    'legacy-block', 'event-legacy', '2026-12-13', 480, 525, 'planned', updatedAt,
    JSON.stringify({ id: 'legacy-block', eventId: 'event-legacy', date: '2026-12-13',
      startMin: 480, endMin: 525, status: 'planned' }),
  );

  const [loaded] = await store.listScheduledBlocks('2026-12-13');
  assert.equal(loaded.updatedAt, updatedAt);
  await store.replaceScheduledBlocksForDate('2026-12-13', [loaded]);

  const row = db.prepare('SELECT updated_at,snapshot_json FROM scheduled_blocks WHERE id=?').get('legacy-block');
  assert.equal(row.updated_at, updatedAt);
  assert.equal(JSON.parse(row.snapshot_json).updatedAt, updatedAt);
});

test('planned batch undo reloads SQLite state, removes next-day additions, restores old blocks, and rejects repeats', async () => {
  const stamp = '2026-12-15T08:00:00.000Z';
  db.prepare('INSERT INTO scheduled_blocks(id,event_id,date,start_min,end_min,status,updated_at,snapshot_json) VALUES(?,?,?,?,?,?,?,?)').run(
    'prior-next-day', 'prior-event', '2026-12-16', 540, 570, 'placed', stamp,
    JSON.stringify({ id: 'prior-next-day', eventId: 'prior-event', campusId: 'north', date: '2026-12-16',
      startMin: 540, endMin: 570, status: 'placed', source: 'auto', gapId: 'old-gap', updatedAt: stamp }),
  );
  const events = [{ id: 'planned-event', category: 'errand', title: '跨日排程', completed: false,
    deadlineIso: '2026-12-20T00:00:00.000Z', updatedAt: stamp }];
  const blocks = [
    { id: 'planned-today', eventId: 'planned-event', campusId: 'north', date: '2026-12-15',
      startMin: 900, endMin: 930, status: 'planned', source: 'auto', gapId: 'today-gap', updatedAt: stamp },
    { id: 'planned-next-day', eventId: 'planned-event', campusId: 'north', date: '2026-12-16',
      startMin: 600, endMin: 630, status: 'planned', source: 'auto', gapId: 'next-gap', updatedAt: stamp },
  ];
  const committed = await store.applyPlannedBatch({ campusId: 'north', events, blocks,
    replaceBlockIds: ['prior-next-day'], label: 'cross-day regression' });

  const undone = await store.undoPlannedScheduleBatch(committed.undoEntry.opId);
  assert.deepEqual(db.prepare('SELECT id,date FROM scheduled_blocks ORDER BY date,id').all().map((row) => ({ ...row })), [
    { id: 'prior-next-day', date: '2026-12-16' },
  ]);
  assert.equal(undone.allBlocks.some((block) => block.id === 'planned-next-day'), false);
  assert.equal(undone.allBlocks.some((block) => block.id === 'planned-today'), false);
  assert.equal(undone.allBlocks.find((block) => block.id === 'prior-next-day').date, '2026-12-16');
  assert.equal(undone.scheduleUndoLog.find((entry) => entry.opId === committed.undoEntry.opId).undone, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events WHERE id=?').get('planned-event').count, 1);
  await assert.rejects(store.undoPlannedScheduleBatch(committed.undoEntry.opId), /没有可撤回的 AI 排程记录/);
});

test('builtin phrase migration preserves hidden state, supports in-place overrides, and restores only builtins', async () => {
  const legacy = db.prepare('INSERT INTO custom_phrases VALUES(?,?,?,?,?,?)');
  const old = ['今天好累少排一半', '下午不想动', '把高数真题挪到明天', '给晚上留 2 小时摸鱼'];
  old.forEach((text, index) => legacy.run(`builtin:lazy:${index + 1}`, 'lazy', text, 1, index === 2 ? 1 : 0, '1970-01-01T00:00:00.000Z'));
  legacy.run('custom-1', 'lazy', '原有自定义短语', 0, 0, '2026-12-12T08:00:00.000Z');

  const initial = await store.listPresetPhraseRecords('lazy');
  assert.deepEqual(initial.filter((item) => item.builtin).map((item) => item.id), [
    'builtin:lazy:0', 'builtin:lazy:1', 'builtin:lazy:2', 'builtin:lazy:3',
  ]);
  assert.equal(initial.find((item) => item.id === 'builtin:lazy:2').text, '写实验报告60分再去取快递');
  assert.equal(initial.find((item) => item.id === 'builtin:lazy:2').deleted, true);

  await store.savePresetPhrase({ id: 'builtin:lazy:2', kind: 'lazy', text: '  实验报告六十分   然后取快递  ' });
  const custom = await store.savePresetPhrase({ kind: 'lazy', text: '新增自定义短语' });
  assert.equal(custom, undefined);
  const customId = db.prepare("SELECT id FROM custom_phrases WHERE text='新增自定义短语'").get().id;
  await store.savePresetPhrase({ id: customId, kind: 'lazy', text: '修改自定义短语' });
  await store.restoreDefaultPhrases('lazy');

  const restored = await store.listPresetPhraseRecords('lazy');
  assert.equal(restored.find((item) => item.id === 'builtin:lazy:2').text, '写实验报告60分再去取快递');
  assert.equal(restored.find((item) => item.id === 'builtin:lazy:2').deleted, false);
  assert.equal(restored.find((item) => item.id === customId).text, '修改自定义短语');
});

test('planned batch payload campus IDs match the enclosing sync envelopes', async () => {
  const events = [{ id: 'batch-event', category: 'errand', title: '取快递', campusId: 'other', deadlineIso: null, updatedAt: '2026-12-12T08:00:00Z' }];
  const blocks = [{ id: 'batch-block', eventId: 'batch-event', campusId: 'other', date: '2026-12-13',
    startMin: 480, endMin: 510, status: 'planned', updatedAt: '2026-12-12T08:00:00Z' }];
  await store.applyPlannedBatch({ campusId: 'north', events, blocks,
    habitRules: [{ id: 'habit-rule', campusId: 'other', title: '背单词' }],
    habitInstances: [{ id: 'habit-instance', campusId: 'other', ruleId: 'habit-rule', date: '2026-12-13' }], label: '回归校验' });
  for (const entityType of ['unified_event', 'scheduled_block', 'habit_rule', 'habit_instance']) {
    const row = db.prepare('SELECT envelope_json FROM v2_outbox WHERE entity_type=?').get(entityType);
    const envelope = JSON.parse(row.envelope_json);
    assert.equal(envelope.campusId, 'north');
    assert.equal(envelope.payload.campusId, 'north');
  }
});

test('habit tombstones remove legacy missing-campus rules while campus filtering excludes foreign rules', async () => {
  const sync = new SqliteSyncV2Store(globalThis.episodicTestConnection);
  await sync.enqueueChange({ entityType: 'habit_rule', entityId: 'legacy-null-campus', campusId: null,
    payload: { id: 'legacy-null-campus', title: '鍏ㄥぉ閮芥湁', status: 'active' }, updatedAt: '2026-12-15T08:00:00Z' });
  await sync.enqueueChange({ entityType: 'habit_rule', entityId: 'foreign-campus-rule', campusId: 'south',
    payload: { id: 'foreign-campus-rule', campusId: 'south', title: '寮傚湴', status: 'active' }, updatedAt: '2026-12-15T08:00:00Z' });
  await sync.enqueueChange({ entityType: 'habit_instance', entityId: 'legacy-instance', campusId: null,
    payload: { id: 'legacy-instance', ruleId: 'legacy-null-campus', date: '2026-12-15', status: 'planned' }, updatedAt: '2026-12-15T08:00:00Z' });

  assert.equal((await sync.listEntities('habit_rule', 'north'))[0].id, 'legacy-null-campus');
  assert.equal((await sync.listEntities('habit_rule', 'north')).some((rule) => rule.id === 'foreign-campus-rule'), false);
  assert.equal((await sync.listEntities('habit_instance', 'north'))[0].id, 'legacy-instance');
  await sync.enqueueChange({ entityType: 'habit_instance', entityId: 'legacy-instance', campusId: null,
    payload: null, deleted: true, updatedAt: '2026-12-15T08:01:00Z' });
  await sync.enqueueChange({ entityType: 'habit_rule', entityId: 'legacy-null-campus', campusId: null,
    payload: null, deleted: true, updatedAt: '2026-12-15T08:01:00Z' });

  assert.deepEqual(await sync.listEntities('habit_rule', 'north'), []);
  assert.deepEqual(await sync.listEntities('habit_instance', 'north'), []);
  assert.equal((await sync.getEntity('habit_rule', 'legacy-null-campus'))?.deleted, true);
});

test('skipping a habit instance removes its unfinished block and queues its tombstone', async () => {
  const stamp = '2026-12-15T08:00:00.000Z';
  db.prepare('INSERT INTO scheduled_blocks(id,event_id,date,start_min,end_min,status,updated_at,snapshot_json) VALUES(?,?,?,?,?,?,?,?)').run(
    'habit-block-today', 'habit:daily-vocab', '2026-12-15', 480, 510, 'placed', stamp,
    JSON.stringify({ id: 'habit-block-today', eventId: 'habit:daily-vocab', ruleId: 'daily-vocab',
      date: '2026-12-15', startMin: 480, endMin: 510, status: 'placed', updatedAt: stamp }),
  );
  await store.applyPlannedBatch({ campusId: 'north', events: [], blocks: [],
    skipInstance: { id: 'habit-instance-today', ruleId: 'daily-vocab', date: '2026-12-15', status: 'skipped' },
    label: 'skip habit today' });

  assert.equal(db.prepare('SELECT id FROM scheduled_blocks WHERE id=?').get('habit-block-today'), undefined);
  const blockTombstone = db.prepare("SELECT envelope_json FROM v2_outbox WHERE entity_type='scheduled_block' AND entity_id=?").get('habit-block-today');
  assert.equal(JSON.parse(blockTombstone.envelope_json).deleted, true);
  const instance = await new SqliteSyncV2Store(globalThis.episodicTestConnection).getEntity('habit_instance', 'habit-instance-today');
  assert.equal(instance.payload.status, 'skipped');
});

test('sync applies scheduled-block envelopes with one timestamp in the row and snapshot', async () => {
  const sync = new SqliteSyncV2Store(globalThis.episodicTestConnection);
  const updatedAt = '2026-12-15T09:30:00.000Z';
  await sync.applySnapshot([{ schemaVersion: 2, changeId: 'remote-habit-block', entityType: 'scheduled_block',
    entityId: 'remote-habit-block', campusId: 'north', baseRevision: 0, revision: 1, deleted: false,
    updatedAt, payload: { id: 'remote-habit-block', eventId: 'habit:daily-vocab', date: '2026-12-15',
      startMin: 480, endMin: 510, status: 'placed' } }], 1);

  const row = db.prepare('SELECT updated_at,snapshot_json FROM scheduled_blocks WHERE id=?').get('remote-habit-block');
  assert.equal(row.updated_at, updatedAt);
  assert.equal(JSON.parse(row.snapshot_json).updatedAt, updatedAt);
});
