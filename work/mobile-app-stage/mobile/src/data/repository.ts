import * as Crypto from 'expo-crypto';
import type { SQLiteDatabase } from 'expo-sqlite';

import { getDatabase, runInTransaction } from './database';
import { planBootstrapMerge } from './bootstrap-merge';
import type { OutboxChange, SyncRepository } from './sync-engine';

export type SyncEntity = {
  entity_type: string;
  entity_id: string;
  revision: number;
  snapshot: Record<string, unknown> | null;
  deleted: boolean;
};

export type ChangeRecord = OutboxChange & {
  revision?: number;
  seq?: number;
  created_at?: string;
};

export type ConflictRecord = {
  conflict_id: string;
  entity_type: string;
  entity_id: string;
  local_snapshot: Record<string, unknown> | null;
  remote_snapshot: Record<string, unknown> | null;
  local_deleted: boolean;
  remote_deleted: boolean;
  remote_revision: number;
  server_conflict_id: string | null;
  reason: string;
  created_at: string;
};

const now = () => new Date().toISOString();

export type InboxNoticeRecord = { notice_id: string; code: string | null; place: string | null; notice_text: string; completed: boolean; created_at: string };
export type LongTaskRecord = { task_id: string; label: string; minutes: number; place: string; created_at: string };

export async function loadClientState<T>(key: string): Promise<T | null> {
  const db = await database();
  const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM client_state WHERE key=?', key);
  return row ? JSON.parse(row.value) as T : null;
}

export async function saveClientState(key: string, value: unknown, connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await database();
  await db.runAsync('INSERT INTO client_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
}

export async function saveInboxNotice(notice: Pick<InboxNoticeRecord, 'notice_id' | 'code' | 'place' | 'notice_text'>): Promise<void> {
  const db = await database();
  await db.runAsync('INSERT INTO inbox_notices(notice_id,code,place,notice_text,created_at) VALUES(?,?,?,?,?) ON CONFLICT(notice_id) DO UPDATE SET code=excluded.code,place=excluded.place,notice_text=excluded.notice_text', notice.notice_id, notice.code, notice.place, notice.notice_text, now());
}

export async function listInboxNotices(): Promise<InboxNoticeRecord[]> {
  const db = await database();
  return (await db.getAllAsync<Omit<InboxNoticeRecord, 'completed'> & { completed: number }>('SELECT * FROM inbox_notices ORDER BY created_at DESC')).map((notice) => ({ ...notice, completed: Boolean(notice.completed) }));
}

export async function completeInboxNotice(id: string): Promise<void> {
  const db = await database();
  await db.runAsync('UPDATE inbox_notices SET completed=1 WHERE notice_id=?', id);
}

export async function saveLongTask(task: Pick<LongTaskRecord, 'task_id' | 'label' | 'minutes' | 'place'>): Promise<void> {
  const db = await database();
  await db.runAsync('INSERT INTO long_tasks(task_id,label,minutes,place,created_at) VALUES(?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET label=excluded.label,minutes=excluded.minutes,place=excluded.place', task.task_id, task.label, task.minutes, task.place, now());
}

export async function listLongTasks(): Promise<LongTaskRecord[]> {
  return (await (await database()).getAllAsync<LongTaskRecord>('SELECT * FROM long_tasks ORDER BY created_at DESC'));
}

export async function deleteLongTask(id: string): Promise<void> {
  await (await database()).runAsync('DELETE FROM long_tasks WHERE task_id=?', id);
}

async function database(): Promise<SQLiteDatabase> {
  return getDatabase();
}

export async function loadDraft<T>(key: string): Promise<T | null> {
  const db = await database();
  const row = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM drafts WHERE key = ?', key,
  );
  return row ? JSON.parse(row.value) as T : null;
}

export async function saveDraft(key: string, value: unknown, connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await database();
  const save = async () => {
    const updatedAt = now();
    await db.runAsync(
      'INSERT INTO drafts(key,value,updated_at) VALUES(?,?,?) '
        + 'ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
      key, JSON.stringify(value), updatedAt,
    );
    if (key.startsWith('course-catalog-') && Array.isArray(value)) {
      const { courseCampusIdFromDraftKey, createSyncV2StorageBridge } = await import('./v2-store.ts');
      const campusId = courseCampusIdFromDraftKey(key);
      if (campusId) await (await createSyncV2StorageBridge()).enqueueChange({
        entityType: 'course_catalog', entityId: campusId, campusId,
        payload: { campusId, termId: 'default', courses: value }, updatedAt,
      }, db);
    }
  };
  if (connection) await save();
  else await runInTransaction(db, save);
}

export async function loadAppEntities(): Promise<SyncEntity[]> {
  const db = await database();
  const rows = await db.getAllAsync<{
    entity_type: string;
    entity_id: string;
    revision: number;
    snapshot_json: string;
    deleted: number;
  }>('SELECT * FROM entities ORDER BY entity_type, entity_id');
  return rows.map((row) => ({
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    revision: row.revision,
    snapshot: JSON.parse(row.snapshot_json),
    deleted: Boolean(row.deleted),
  }));
}

export async function saveLocalEntity(
  deviceId: string,
  entityType: string,
  entityId: string,
  snapshot: Record<string, unknown> | null,
  deleted = false,
): Promise<string> {
  const db = await database();
  let changeId = '';
  await runInTransaction(db, async () => {
    const entity = await readEntity(db, entityType, entityId);
    const blocked = await db.getFirstAsync<{ conflict_id: string }>(
      'SELECT conflict_id FROM conflicts WHERE entity_type=? AND entity_id=? LIMIT 1',
      entityType, entityId,
    );
    if (blocked) throw new Error('此数据存在待处理冲突，请先选择保留哪个版本。');

    if (entity && entity.snapshot_json === JSON.stringify(snapshot)
        && Boolean(entity.deleted) === deleted) {
      return;
    }

    const baseRevision = entity?.revision ?? 0;
    const createdAt = now();
    const pending = await db.getFirstAsync<{ change_id: string }>(
      'SELECT change_id FROM outbox WHERE entity_type=? AND entity_id=? AND status=? '
        + 'ORDER BY created_at LIMIT 1', entityType, entityId, 'pending',
    );
    const sending = await db.getFirstAsync<{ base_revision: number }>(
      'SELECT base_revision FROM outbox WHERE entity_type=? AND entity_id=? AND status=? '
        + 'ORDER BY created_at DESC LIMIT 1', entityType, entityId, 'sending',
    );
    const effectiveBaseRevision = pending
      ? baseRevision
      : sending
        ? Math.max(baseRevision, sending.base_revision + 1)
        : baseRevision;
    changeId = pending?.change_id ?? Crypto.randomUUID();
    await db.runAsync(
      'INSERT INTO entities(entity_type,entity_id,revision,snapshot_json,deleted,updated_at) '
        + 'VALUES(?,?,?,?,?,?) ON CONFLICT(entity_type,entity_id) DO UPDATE SET '
        + 'snapshot_json=excluded.snapshot_json,deleted=excluded.deleted,updated_at=excluded.updated_at',
      entityType, entityId, baseRevision, JSON.stringify(snapshot), Number(deleted), createdAt,
    );
    await db.runAsync(
      'INSERT INTO outbox(change_id,device_id,entity_type,entity_id,base_revision,'
        + 'snapshot_json,deleted,status,created_at) VALUES(?,?,?,?,?,?,?,?,?) '
        + 'ON CONFLICT(change_id) DO UPDATE SET device_id=excluded.device_id,'
        + 'snapshot_json=excluded.snapshot_json,deleted=excluded.deleted',
      changeId, deviceId, entityType, entityId, effectiveBaseRevision,
      snapshot === null ? null : JSON.stringify(snapshot), Number(deleted), 'pending', createdAt,
    );
  });
  return changeId;
}

export async function listConflicts(): Promise<ConflictRecord[]> {
  const db = await database();
  const rows = await db.getAllAsync<{
    conflict_id: string;
    entity_type: string;
    entity_id: string;
    local_snapshot_json: string | null;
    remote_snapshot_json: string | null;
    remote_revision: number;
    local_deleted: number;
    remote_deleted: number;
    server_conflict_id: string | null;
    reason: string;
    created_at: string;
  }>('SELECT * FROM conflicts ORDER BY created_at DESC');
  return rows.map((row) => ({
    conflict_id: row.conflict_id,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    local_snapshot: row.local_snapshot_json ? JSON.parse(row.local_snapshot_json) : null,
    remote_snapshot: row.remote_snapshot_json ? JSON.parse(row.remote_snapshot_json) : null,
    remote_revision: row.remote_revision,
    local_deleted: Boolean(row.local_deleted),
    remote_deleted: Boolean(row.remote_deleted),
    server_conflict_id: row.server_conflict_id,
    reason: row.reason,
    created_at: row.created_at,
  }));
}

export async function resolveLocalConflict(
  conflictId: string,
  deviceId: string,
  choice: 'local' | 'desktop',
): Promise<void> {
  const db = await database();
  await runInTransaction(db, async () => {
    const conflict = await db.getFirstAsync<{
      entity_type: string;
      entity_id: string;
      local_snapshot_json: string | null;
      remote_snapshot_json: string | null;
      remote_revision: number;
      local_deleted: number;
      remote_deleted: number;
    }>('SELECT * FROM conflicts WHERE conflict_id=?', conflictId);
    if (!conflict) return;
    const selectedJson = choice === 'local'
      ? conflict.local_snapshot_json
      : conflict.remote_snapshot_json;
    const selected = selectedJson === null ? null : JSON.parse(selectedJson) as Record<string, unknown>;
    const deleted = choice === 'local' ? Boolean(conflict.local_deleted) : Boolean(conflict.remote_deleted);
    await db.runAsync(
      'DELETE FROM conflicts WHERE conflict_id=?', conflictId,
    );
    await db.runAsync(
      'DELETE FROM outbox WHERE entity_type=? AND entity_id=?',
      conflict.entity_type, conflict.entity_id,
    );
    await db.runAsync(
      'INSERT INTO entities(entity_type,entity_id,revision,snapshot_json,deleted,updated_at) '
        + 'VALUES(?,?,?,?,?,?) ON CONFLICT(entity_type,entity_id) DO UPDATE SET '
        + 'revision=excluded.revision,snapshot_json=excluded.snapshot_json,'
        + 'deleted=excluded.deleted,updated_at=excluded.updated_at',
      conflict.entity_type, conflict.entity_id, conflict.remote_revision,
      JSON.stringify(selected), Number(deleted), now(),
    );
    if (choice === 'local') {
      if (conflict.entity_type === 'trip') {
        await insertOutbox(db, deviceId, conflict.entity_type, conflict.entity_id,
          conflict.remote_revision, selected, deleted, 'blocked');
      } else {
        await insertOutbox(db, deviceId, conflict.entity_type, conflict.entity_id,
          conflict.remote_revision, selected, deleted);
      }
    }
    if (conflict.entity_type === 'trip') {
      if (needsTripRouteReview(selected, deleted)) {
        await saveDraft('trip-route-review', {
          entity_id: conflict.entity_id,
          snapshot: selected,
          deleted: false,
        });
      } else {
        await db.runAsync('DELETE FROM drafts WHERE key=?', 'trip-route-review');
      }
    }
  });
}

export async function applyServerResolution(
  conflictId: string,
  result: {
    entity_type: string;
    entity_id: string;
    revision: number;
    snapshot: Record<string, unknown> | null;
    deleted: boolean;
  },
): Promise<void> {
  const db = await database();
  await runInTransaction(db, async () => {
    await writeEntity(db, {
      entity_type: result.entity_type,
      entity_id: result.entity_id,
      revision: result.revision,
      snapshot: result.snapshot,
      deleted: result.deleted,
    });
    await db.runAsync('DELETE FROM outbox WHERE entity_type=? AND entity_id=?',
      result.entity_type, result.entity_id);
    await db.runAsync('DELETE FROM conflicts WHERE conflict_id=?', conflictId);
    if (result.entity_type === 'trip') {
      if (needsTripRouteReview(result.snapshot, result.deleted)) {
        await db.runAsync(
          'INSERT INTO drafts(key,value,updated_at) VALUES(?,?,?) '
            + 'ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
          'trip-route-review', JSON.stringify({ entity_id: result.entity_id,
            snapshot: result.snapshot, deleted: false }), now(),
        );
      } else {
        await db.runAsync('DELETE FROM drafts WHERE key=?', 'trip-route-review');
      }
    }
  });
}

function needsTripRouteReview(
  snapshot: Record<string, unknown> | null,
  deleted: boolean,
): snapshot is Record<string, unknown> {
  return snapshot !== null && !deleted && snapshot.closed !== true;
}

export async function loadPendingTripReview(): Promise<{
  entity_id: string;
  snapshot: Record<string, unknown> | null;
  deleted: boolean;
} | null> {
  return loadDraft('trip-route-review');
}

export async function confirmTripRouteReview(
  deviceId: string,
  entityId: string,
  snapshot: Record<string, unknown>,
  eventSnapshot: Record<string, unknown>,
): Promise<void> {
  const db = await database();
  await runInTransaction(db, async () => {
    const entity = await readEntity(db, 'trip', entityId);
    if (!entity || snapshot.trip_id !== entityId || eventSnapshot.trip_id !== entityId) {
      throw new Error('待确认行程已不存在，无法保存新路线。');
    }
    const revision = entity.revision;
    await writeEntity(db, {
      entity_type: 'trip', entity_id: entityId, revision,
      snapshot, deleted: false,
    });
    const queuedTrip = await db.getFirstAsync<{ change_id: string }>(
      'SELECT change_id FROM outbox WHERE entity_type=? AND entity_id=? LIMIT 1',
      'trip', entityId,
    );
    if (queuedTrip) {
      await db.runAsync(
        'UPDATE outbox SET snapshot_json=?,deleted=0,status=? WHERE change_id=?',
        JSON.stringify(snapshot), 'pending', queuedTrip.change_id,
      );
    } else {
      await insertOutbox(db, deviceId, 'trip', entityId, revision, snapshot, false);
    }
    const eventId = String(eventSnapshot.event_uuid);
    await writeEntity(db, {
      entity_type: 'trip_event', entity_id: eventId, revision: 0,
      snapshot: eventSnapshot, deleted: false,
    });
    await insertOutbox(db, deviceId, 'trip_event', eventId, 0, eventSnapshot, false);
    await db.runAsync('DELETE FROM drafts WHERE key=?', 'trip-route-review');
  });
}

export async function setSyncCredentialState(deviceId: string): Promise<void> {
  const db = await database();
  await runInTransaction(db, async () => {
    await db.runAsync(
      'INSERT INTO client_state(key,value) VALUES(?,?) '
        + 'ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      'device_id', deviceId,
    );
    await db.runAsync('UPDATE outbox SET device_id=?', deviceId);
  });
}

export async function getLocalDeviceId(): Promise<string> {
  const db = await database();
  const existing = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM client_state WHERE key=?', 'device_id',
  );
  if (existing) return existing.value;
  const deviceId = Crypto.randomUUID();
  await db.runAsync(
    'INSERT INTO client_state(key,value) VALUES(?,?)', 'device_id', deviceId,
  );
  return deviceId;
}

export async function resetBootstrapState(): Promise<void> {
  const db = await database();
  await db.runAsync('DELETE FROM client_state WHERE key=?', 'bootstrapped');
}

export async function recoverInterruptedOutbox(): Promise<void> {
  const db = await database();
  await db.runAsync(
    'UPDATE outbox SET status=? WHERE status=? AND NOT EXISTS ('
      + 'SELECT 1 FROM conflicts WHERE conflicts.entity_type=outbox.entity_type '
      + 'AND conflicts.entity_id=outbox.entity_id)',
    'pending', 'sending',
  );
}

async function readEntity(
  db: SQLiteDatabase,
  entityType: string,
  entityId: string,
): Promise<{ revision: number; snapshot_json: string; deleted: number } | null> {
  return db.getFirstAsync(
    'SELECT revision,snapshot_json,deleted FROM entities WHERE entity_type=? AND entity_id=?',
    entityType, entityId,
  );
}

async function insertOutbox(
  db: SQLiteDatabase,
  deviceId: string,
  entityType: string,
  entityId: string,
  baseRevision: number,
  snapshot: Record<string, unknown> | null,
  deleted: boolean,
  status = 'pending',
): Promise<void> {
  await db.runAsync(
    'INSERT INTO outbox(change_id,device_id,entity_type,entity_id,base_revision,'
      + 'snapshot_json,deleted,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    Crypto.randomUUID(), deviceId, entityType, entityId, baseRevision,
    snapshot === null ? null : JSON.stringify(snapshot), Number(deleted), status, now(),
  );
}

class SqliteSyncRepository implements SyncRepository {
  recoverSending(): Promise<void> {
    return recoverInterruptedOutbox();
  }

  async isBootstrapped(): Promise<boolean> {
    const db = await database();
    return Boolean(await db.getFirstAsync('SELECT 1 FROM client_state WHERE key=?', 'bootstrapped'));
  }

  async applyBootstrapSnapshot(snapshot: { entities: unknown[]; cursor: number }): Promise<void> {
    const db = await database();
    await runInTransaction(db, async () => {
      const localEntities = await loadEntityRows(db);
      const remoteEntities = snapshot.entities.map(readSyncEntity);
      const queuedRows = await db.getAllAsync<{ entity_type: string; entity_id: string }>(
        'SELECT DISTINCT entity_type,entity_id FROM outbox',
      );
      const queuedKeys = new Set(queuedRows.map(({ entity_type, entity_id }) =>
        `${entity_type}:${entity_id}`));
      const decisions = planBootstrapMerge(localEntities, remoteEntities, queuedKeys);
      for (const decision of decisions) {
        if (decision.kind === 'apply') {
          await writeEntity(db, decision.entity);
          continue;
        }
        const local = decision.local;
        const remote = decision.remote;
        const queued = decision.queued ? await db.getFirstAsync<{ change_id: string }>(
          'SELECT change_id FROM outbox WHERE entity_type=? AND entity_id=? LIMIT 1',
          local.entity_type, local.entity_id,
        ) : null;
        {
          await saveConflict(db, {
            entity_type: local.entity_type,
            entity_id: local.entity_id,
            localSnapshot: local.snapshot,
            remoteSnapshot: remote?.snapshot ?? null,
            remoteRevision: remote?.revision ?? 0,
            localDeleted: local.deleted,
            remoteDeleted: remote?.deleted ?? true,
            serverConflictId: null,
            changeId: queued?.change_id ?? null,
            reason: remote
              ? '首次连接时手机和电脑已有不同数据'
              : '手机保存的数据尚未出现在电脑端，可选择导入或丢弃',
          });
        }
      }
      await db.runAsync(
        'INSERT INTO client_state(key,value) VALUES(?,?) '
          + 'ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        'cursor', String(snapshot.cursor),
      );
      await db.runAsync(
        'INSERT INTO client_state(key,value) VALUES(?,?) '
          + 'ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        'bootstrapped', '1',
      );
    });
  }

  async getCursor(): Promise<number> {
    const db = await database();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM client_state WHERE key=?', 'cursor',
    );
    return row ? Number(row.value) : 0;
  }

  async listOutbox(): Promise<OutboxChange[]> {
    const db = await database();
    await runInTransaction(db, async () => {
      await db.runAsync(
        'UPDATE outbox SET status=? WHERE status=? AND NOT EXISTS ('
          + 'SELECT 1 FROM conflicts WHERE conflicts.entity_type=outbox.entity_type '
          + 'AND conflicts.entity_id=outbox.entity_id)',
        'sending', 'pending',
      );
    });
    const rows = await db.getAllAsync<{
      change_id: string;
      device_id: string;
      entity_type: string;
      entity_id: string;
      base_revision: number;
      snapshot_json: string | null;
      deleted: number;
    }>('SELECT * FROM outbox WHERE status=? ORDER BY created_at,entity_type,entity_id', 'sending');
    return rows.map((row) => ({
      change_id: row.change_id,
      device_id: row.device_id,
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      base_revision: row.base_revision,
      snapshot: row.snapshot_json ? JSON.parse(row.snapshot_json) : null,
      deleted: Boolean(row.deleted),
    }));
  }

  async acknowledgeChange(changeId: string, revision: number): Promise<void> {
    const db = await database();
    await runInTransaction(db, async () => {
      const change = await db.getFirstAsync<{
        entity_type: string;
        entity_id: string;
        snapshot_json: string | null;
        deleted: number;
      }>('SELECT * FROM outbox WHERE change_id=?', changeId);
      if (change) {
        await db.runAsync(
          'UPDATE entities SET revision=?,updated_at=? WHERE entity_type=? AND entity_id=?',
          revision, now(), change.entity_type, change.entity_id,
        );
        await db.runAsync('DELETE FROM outbox WHERE change_id=?', changeId);
      }
    });
  }

  async savePushConflict(change: OutboxChange, result: Record<string, unknown>): Promise<void> {
    const db = await database();
    const current = await readEntity(db, change.entity_type, change.entity_id);
    await runInTransaction(db, async () => {
      await saveConflict(db, {
        entity_type: change.entity_type,
        entity_id: change.entity_id,
        localSnapshot: change.snapshot,
        remoteSnapshot: objectOrNull(result.current_snapshot),
        remoteRevision: numeric(result.current_revision),
        localDeleted: change.deleted,
        remoteDeleted: Boolean(result.current_deleted),
        serverConflictId: typeof result.conflict_id === 'string' ? result.conflict_id : null,
        changeId: change.change_id,
        reason: '电脑端和手机端分别修改了同一条数据',
      });
      await db.runAsync('UPDATE outbox SET status=? WHERE change_id=?', 'blocked', change.change_id);
      if (current) {
        await db.runAsync(
          'UPDATE entities SET revision=? WHERE entity_type=? AND entity_id=?',
          numeric(result.current_revision), change.entity_type, change.entity_id,
        );
      }
    });
  }

  async resetSending(): Promise<void> {
    const db = await database();
    await db.runAsync('UPDATE outbox SET status=? WHERE status=?', 'pending', 'sending');
  }

  async applyRemotePage(changes: unknown[], nextCursor: number, deviceId: string): Promise<void> {
    const db = await database();
    await runInTransaction(db, async () => {
      for (const raw of changes) {
        const change = readChange(raw);
        const echo = change.device_id === deviceId;
        const entity = await readEntity(db, change.entity_type, change.entity_id);
        const ownPending = await db.getFirstAsync<{ change_id: string }>(
          'SELECT change_id FROM outbox WHERE entity_type=? AND entity_id=? LIMIT 1',
          change.entity_type, change.entity_id,
        );
        if (echo) {
          await db.runAsync('DELETE FROM outbox WHERE change_id=?', change.change_id);
          if (entity && !ownPending) {
            await writeEntity(db, {
              entity_type: change.entity_type,
              entity_id: change.entity_id,
              revision: change.revision,
              snapshot: change.snapshot,
              deleted: change.deleted,
            });
          }
          await db.runAsync(
            'INSERT OR IGNORE INTO applied_changes(change_id) VALUES(?)', change.change_id,
          );
          continue;
        }
        if (await db.getFirstAsync('SELECT 1 FROM applied_changes WHERE change_id=?', change.change_id)) {
          continue;
        }
        const pending = await db.getFirstAsync<{ change_id: string }>(
          'SELECT change_id FROM outbox WHERE entity_type=? AND entity_id=? LIMIT 1',
          change.entity_type, change.entity_id,
        );
        if (pending && entity && change.revision > entity.revision) {
          const pendingChange = await db.getFirstAsync<{ snapshot_json: string | null; deleted: number }>(
            'SELECT snapshot_json,deleted FROM outbox WHERE change_id=?', pending.change_id,
          );
          await saveConflict(db, {
            entity_type: change.entity_type,
            entity_id: change.entity_id,
            localSnapshot: pendingChange?.snapshot_json ? JSON.parse(pendingChange.snapshot_json) : null,
            remoteSnapshot: change.snapshot,
            remoteRevision: change.revision,
            localDeleted: Boolean(pendingChange?.deleted),
            remoteDeleted: change.deleted,
            serverConflictId: null,
            changeId: pending.change_id,
            reason: '電腦端有新版本，手机保留了尚未上传的修改',
          });
          await db.runAsync('DELETE FROM outbox WHERE entity_type=? AND entity_id=?',
            change.entity_type, change.entity_id);
        } else {
          await writeEntity(db, {
            entity_type: change.entity_type,
            entity_id: change.entity_id,
            revision: change.revision,
            snapshot: change.snapshot,
            deleted: change.deleted,
          });
        }
        await db.runAsync(
          'INSERT OR IGNORE INTO applied_changes(change_id) VALUES(?)', change.change_id,
        );
      }
      await db.runAsync(
        'INSERT INTO client_state(key,value) VALUES(?,?) '
          + 'ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        'cursor', String(nextCursor),
      );
    });
  }
}

async function loadEntityRows(db: SQLiteDatabase): Promise<SyncEntity[]> {
  const rows = await db.getAllAsync<{
    entity_type: string;
    entity_id: string;
    revision: number;
    snapshot_json: string;
    deleted: number;
  }>('SELECT * FROM entities');
  return rows.map((row) => ({
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    revision: row.revision,
    snapshot: JSON.parse(row.snapshot_json),
    deleted: Boolean(row.deleted),
  }));
}

export const syncRepository = new SqliteSyncRepository();

async function writeEntity(db: SQLiteDatabase, entity: SyncEntity): Promise<void> {
  await db.runAsync(
    'INSERT INTO entities(entity_type,entity_id,revision,snapshot_json,deleted,updated_at) '
      + 'VALUES(?,?,?,?,?,?) ON CONFLICT(entity_type,entity_id) DO UPDATE SET '
      + 'revision=excluded.revision,snapshot_json=excluded.snapshot_json,'
      + 'deleted=excluded.deleted,updated_at=excluded.updated_at',
    entity.entity_type, entity.entity_id, entity.revision,
    JSON.stringify(entity.snapshot), Number(entity.deleted), now(),
  );
}

async function saveConflict(
  db: SQLiteDatabase,
  input: {
    entity_type: string;
    entity_id: string;
    localSnapshot: Record<string, unknown> | null;
    remoteSnapshot: Record<string, unknown> | null;
    remoteRevision: number;
    localDeleted: boolean;
    remoteDeleted: boolean;
    serverConflictId: string | null;
    changeId: string | null;
    reason: string;
  },
): Promise<string> {
  const existing = await db.getFirstAsync<{ conflict_id: string }>(
    'SELECT conflict_id FROM conflicts WHERE entity_type=? AND entity_id=? LIMIT 1',
    input.entity_type, input.entity_id,
  );
  const conflictId = existing?.conflict_id ?? Crypto.randomUUID();
  await db.runAsync(
    'INSERT INTO conflicts(conflict_id,entity_type,entity_id,local_snapshot_json,'
      + 'remote_snapshot_json,remote_revision,local_deleted,remote_deleted,server_conflict_id,'
      + 'change_id,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) '
      + 'ON CONFLICT(conflict_id) DO UPDATE SET local_snapshot_json=excluded.local_snapshot_json,'
      + 'remote_snapshot_json=excluded.remote_snapshot_json,remote_revision=excluded.remote_revision,'
      + 'local_deleted=excluded.local_deleted,remote_deleted=excluded.remote_deleted,'
      + 'server_conflict_id=excluded.server_conflict_id,change_id=excluded.change_id,'
      + 'reason=excluded.reason,created_at=excluded.created_at',
    conflictId, input.entity_type, input.entity_id,
    input.localSnapshot === null ? null : JSON.stringify(input.localSnapshot),
    input.remoteSnapshot === null ? null : JSON.stringify(input.remoteSnapshot),
    input.remoteRevision, Number(input.localDeleted), Number(input.remoteDeleted),
    input.serverConflictId, input.changeId, input.reason, now(),
  );
  return conflictId;
}

function readSyncEntity(value: unknown): SyncEntity {
  if (!value || typeof value !== 'object') throw new Error('电脑端完整快照包含无效实体。');
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.entity_type !== 'string' || typeof candidate.entity_id !== 'string'
      || !Number.isInteger(candidate.revision) || typeof candidate.deleted !== 'boolean'
      || (candidate.snapshot !== null && typeof candidate.snapshot !== 'object')) {
    throw new Error('电脑端完整快照包含无效实体。');
  }
  return candidate as unknown as SyncEntity;
}

function readChange(value: unknown): ChangeRecord & { device_id: string; revision: number } {
  if (!value || typeof value !== 'object') throw new Error('电脑端同步变更无效。');
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.change_id !== 'string' || typeof candidate.device_id !== 'string'
      || typeof candidate.entity_type !== 'string' || typeof candidate.entity_id !== 'string'
      || !Number.isInteger(candidate.revision) || typeof candidate.deleted !== 'boolean'
      || (candidate.snapshot !== null && typeof candidate.snapshot !== 'object')) {
    throw new Error('电脑端同步变更无效。');
  }
  return candidate as unknown as ChangeRecord & { device_id: string; revision: number };
}

function objectOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function numeric(value: unknown): number {
  return Number.isInteger(value) && Number(value) >= 0 ? Number(value) : 0;
}
