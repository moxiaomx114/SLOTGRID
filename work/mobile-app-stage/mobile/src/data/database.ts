import * as SQLite from 'expo-sqlite';

const DATABASE_NAME = 'campus-planner.db';

let databasePromise: Promise<SQLite.SQLiteDatabase> | null = null;
let transactionQueue: Promise<unknown> = Promise.resolve();

export async function getDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (!databasePromise) {
    databasePromise = initializeDatabase();
  }
  return databasePromise;
}

export function runInTransaction<T>(
  database: SQLite.SQLiteDatabase,
  operation: () => Promise<T>,
): Promise<T> {
  const current = transactionQueue.then(async () => {
    let result!: T;
    await database.withTransactionAsync(async () => {
      result = await operation();
    });
    return result;
  });
  transactionQueue = current.catch(() => undefined);
  return current;
}

async function initializeDatabase(): Promise<SQLite.SQLiteDatabase> {
  const database = await SQLite.openDatabaseAsync(DATABASE_NAME);
  await database.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS client_state (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS drafts (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS inbox_notices (
      notice_id TEXT PRIMARY KEY NOT NULL,
      code TEXT,
      place TEXT,
      notice_text TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS long_tasks (
      task_id TEXT PRIMARY KEY NOT NULL,
      label TEXT NOT NULL,
      minutes INTEGER NOT NULL,
      place TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS entities (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      snapshot_json TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (entity_type, entity_id)
    );

    CREATE TABLE IF NOT EXISTS outbox (
      change_id TEXT PRIMARY KEY NOT NULL,
      device_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      base_revision INTEGER NOT NULL,
      snapshot_json TEXT,
      deleted INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS outbox_by_entity
      ON outbox(entity_type, entity_id, created_at);

    CREATE TABLE IF NOT EXISTS applied_changes (
      change_id TEXT PRIMARY KEY NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conflicts (
      conflict_id TEXT PRIMARY KEY NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      local_snapshot_json TEXT,
      remote_snapshot_json TEXT,
      remote_revision INTEGER NOT NULL DEFAULT 0,
      local_deleted INTEGER NOT NULL DEFAULT 0,
      remote_deleted INTEGER NOT NULL DEFAULT 0,
      server_conflict_id TEXT,
      change_id TEXT,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conflicts_by_entity
      ON conflicts(entity_type, entity_id);
    CREATE INDEX IF NOT EXISTS outbox_by_status
      ON outbox(status, created_at);

    CREATE TABLE IF NOT EXISTS v2_entities (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      snapshot_json TEXT,
      deleted INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (entity_type, entity_id)
    );

    CREATE TABLE IF NOT EXISTS v2_outbox (
      change_id TEXT PRIMARY KEY NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      base_revision INTEGER NOT NULL,
      envelope_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS v2_outbox_by_entity
      ON v2_outbox(entity_type, entity_id, status, created_at);
    CREATE INDEX IF NOT EXISTS v2_outbox_by_status
      ON v2_outbox(status, created_at);

    CREATE TABLE IF NOT EXISTS v2_conflicts (
      conflict_id TEXT PRIMARY KEY NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      conflict_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS v2_applied_change_ids (
      change_id TEXT PRIMARY KEY NOT NULL,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS v2_cursor (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS v2_authorization (
      key TEXT PRIMARY KEY NOT NULL,
      authorization_revision INTEGER NOT NULL DEFAULT 1,
      allow_l2_samples INTEGER NOT NULL DEFAULT 1,
      allow_l3_memory INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS v2_device_applied_revisions (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      device_applied_revision INTEGER NOT NULL,
      applied_at TEXT NOT NULL,
      PRIMARY KEY(entity_type, entity_id)
    );

    CREATE TABLE IF NOT EXISTS v2_proposal_receipts (
      device_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      status TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(device_id, run_id, proposal_id, status)
    );

    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY NOT NULL,
      category TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0,
      deadline_iso TEXT,
      updated_at TEXT NOT NULL,
      snapshot_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_by_category
      ON events(category, completed, deadline_iso);

    CREATE TABLE IF NOT EXISTS scheduled_blocks (
      id TEXT PRIMARY KEY NOT NULL,
      event_id TEXT NOT NULL,
      date TEXT NOT NULL,
      start_min INTEGER NOT NULL,
      end_min INTEGER NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      snapshot_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scheduled_blocks_by_date
      ON scheduled_blocks(date, start_min, end_min);
    CREATE INDEX IF NOT EXISTS scheduled_blocks_by_event
      ON scheduled_blocks(event_id, date);

    CREATE TABLE IF NOT EXISTS episodic_samples (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL,
      campus_id TEXT NOT NULL,
      mobility_id TEXT,
      expected_min REAL NOT NULL,
      actual_min REAL NOT NULL,
      is_incident INTEGER NOT NULL DEFAULT 0,
      is_outlier INTEGER NOT NULL DEFAULT 0,
      recorded_at TEXT NOT NULL,
      snapshot_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS episodic_samples_by_campus_kind
      ON episodic_samples(campus_id, kind, recorded_at);
    CREATE INDEX IF NOT EXISTS episodic_samples_by_flags
      ON episodic_samples(is_incident, is_outlier, recorded_at);

    CREATE TABLE IF NOT EXISTS custom_phrases (
      id TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS custom_phrases_by_kind
      ON custom_phrases(kind, deleted, builtin, created_at);
  `);

  return database;
}
