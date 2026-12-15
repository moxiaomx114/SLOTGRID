import type { SQLiteDatabase } from 'expo-sqlite';

import type {
  SyncV2AuthorizationState,
  SyncV2DeviceAppliedRevision,
  SyncV2EntityType,
  SyncV2Envelope,
  SyncV2ProposalReceipt,
} from '../domain/contracts.ts';
import { getDatabase, runInTransaction } from './database.ts';
import { mergePendingEnvelope, preserveLocalEventCredential, redactUnifiedEventPayload } from './sync-v2-pure.ts';
import { ensureStableCourseIds } from '../domain/campus-course-catalog.ts';
import { DEFAULT_CAMPUS_PROFILES_V2 } from '../domain/campus-v2.ts';

export { mergePendingEnvelope, preserveLocalEventCredential, redactUnifiedEventPayload } from './sync-v2-pure.ts';

const AUTHORIZATION_KEY = 'device';
const CURSOR_KEY = 'server';
const BOOTSTRAPPED_KEY = 'bootstrapped';

function ensureIsoTimestamp(value: unknown, fallback?: string): string {
  for (const candidate of [value, fallback]) {
    if (typeof candidate === 'string' && candidate.trim() && Number.isFinite(Date.parse(candidate))) {
      return candidate;
    }
  }
  return new Date().toISOString();
}

export type SyncV2OutboxRecord = {
  envelope: SyncV2Envelope;
  status: 'pending' | 'sending';
  createdAt: string;
};

export class SqliteSyncV2Store {
  private database: Promise<SQLiteDatabase>;

  constructor(database?: SQLiteDatabase) {
    this.database = database ? Promise.resolve(database) : getDatabase();
  }

  async isBootstrapped(): Promise<boolean> {
    const db = await this.database;
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM v2_cursor WHERE key=?', BOOTSTRAPPED_KEY,
    );
    return row?.value === '1';
  }

  async listEntities(entityType: SyncV2EntityType, campusId?: string): Promise<Array<Record<string, unknown>>> {
    const db = await this.database;
    const rows = await db.getAllAsync<{ snapshot_json: string }>(
      'SELECT snapshot_json FROM v2_entities WHERE entity_type=? AND deleted=0 AND snapshot_json IS NOT NULL ORDER BY entity_id',
      entityType,
    );
    return rows.map(({ snapshot_json }) => JSON.parse(snapshot_json) as Record<string, unknown>)
      .filter((item) => campusId === undefined || !item.campusId || item.campusId === campusId);
  }

  async migrateLocalBusinessData(): Promise<number> {
    const db = await this.database;
    let migrated = 0;
    await runInTransaction(db, async () => {
      const queued = async (entityType: SyncV2EntityType, entityId: string, campusId: string | null,
        payload: unknown | null, deleted = false, updatedAt = new Date().toISOString()) => {
        const present = await db.getFirstAsync<{ present: number }>(
          'SELECT 1 AS present FROM v2_entities WHERE entity_type=? AND entity_id=? UNION ALL '
            + 'SELECT 1 AS present FROM v2_outbox WHERE entity_type=? AND entity_id=? LIMIT 1',
          entityType, entityId, entityType, entityId);
        if (present) return;
        await this.enqueueChange({ entityType, entityId, campusId, payload, deleted, updatedAt }, db);
        migrated += 1;
      };
      const state = async <T>(key: string): Promise<T | null> => {
        const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM client_state WHERE key=?', key);
        return row ? JSON.parse(row.value) as T : null;
      };
      const campuses = await state<Array<Record<string, unknown>>>('sg_v2_campuses') ?? DEFAULT_CAMPUS_PROFILES_V2;
      for (const campus of campuses ?? []) {
        if (typeof campus.id === 'string') await queued('campus_v2', campus.id, campus.id, campus, false,
          typeof campus.updatedAt === 'string' ? campus.updatedAt : undefined);
      }
      const drafts = await db.getAllAsync<{ key: string; value: string; updated_at: string }>(
        "SELECT key,value,updated_at FROM drafts WHERE key LIKE 'course-catalog-%' ORDER BY key");
      for (const draft of drafts) {
        let campusId = draft.key.slice('course-catalog-'.length);
        if (campusId.startsWith('custom:v2-')) campusId = campusId.slice('custom:v2-'.length);
        const courses = JSON.parse(draft.value) as unknown;
        if (Array.isArray(courses)) await queued('course_catalog', campusId, campusId,
          { campusId, termId: 'default', courses }, false, draft.updated_at);
      }
      const overrides = await state<Array<Record<string, unknown>>>('sg_v2_day_overrides');
      for (const item of overrides ?? []) {
        if (typeof item.id === 'string') await queued('day_override', item.id,
          typeof item.campusId === 'string' ? item.campusId : null, item, false,
          typeof item.updatedAt === 'string' ? item.updatedAt : undefined);
      }
      const rules = await state<Record<string, unknown>>('sg_v2_rest_rules');
      if (rules) await queued('rest_rules', 'global', null, { ...rules, id: 'global' });
      const events = await db.getAllAsync<{ id: string; snapshot_json: string; updated_at: string }>(
        'SELECT id,snapshot_json,updated_at FROM events ORDER BY updated_at,id');
      for (const row of events) {
        const event = JSON.parse(row.snapshot_json) as Record<string, unknown>;
        event.updatedAt = ensureIsoTimestamp(event.updatedAt, row.updated_at);
        await queued('unified_event', row.id, typeof event.campusId === 'string' ? event.campusId : null,
          event, false, event.updatedAt as string);
      }
      const blocks = await db.getAllAsync<{ id: string; snapshot_json: string; updated_at: string }>(
        'SELECT id,snapshot_json,updated_at FROM scheduled_blocks ORDER BY date,start_min,id');
      for (const row of blocks) {
        const block = JSON.parse(row.snapshot_json) as Record<string, unknown>;
        block.updatedAt = ensureIsoTimestamp(block.updatedAt, row.updated_at);
        await queued('scheduled_block', row.id, typeof block.campusId === 'string' ? block.campusId : null,
          block, false, block.updatedAt as string);
      }
      const authorization = await this.getAuthorization();
      if (authorization.allowL2Samples) {
        const samples = await db.getAllAsync<{ id: string; campus_id: string; snapshot_json: string; recorded_at: string }>(
          'SELECT id,campus_id,snapshot_json,recorded_at FROM episodic_samples ORDER BY recorded_at,id');
        for (const row of samples) await queued('episodic_sample', row.id, row.campus_id,
          JSON.parse(row.snapshot_json), false, row.recorded_at);
      }
      if (authorization.allowL3Memory) {
        const memories = await state<Array<Record<string, unknown>>>('sg_v2_l3_memories');
        for (const memory of memories ?? []) {
          if (typeof memory.id === 'string') await queued('l3_memory', memory.id, null, memory, false,
            typeof memory.updatedAt === 'string' ? memory.updatedAt : undefined);
        }
      }
    });
    return migrated;
  }

  async getCursor(): Promise<number> {
    const db = await this.database;
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM v2_cursor WHERE key=?', CURSOR_KEY,
    );
    return row ? Number(row.value) || 0 : 0;
  }

  async getAuthorization(): Promise<SyncV2AuthorizationState> {
    const db = await this.database;
    const row = await db.getFirstAsync<{
      authorization_revision: number;
      allow_l2_samples: number;
      allow_l3_memory: number;
    }>('SELECT authorization_revision,allow_l2_samples,allow_l3_memory FROM v2_authorization WHERE key=?', AUTHORIZATION_KEY);
    return row ? {
      authorizationRevision: row.authorization_revision,
      allowL2Samples: row.allow_l2_samples === 1,
      allowL3Memory: row.allow_l3_memory === 1,
    } : { authorizationRevision: 1, allowL2Samples: false, allowL3Memory: false };
  }

  async saveAuthorization(value: SyncV2AuthorizationState): Promise<void> {
    const db = await this.database;
    await runInTransaction(db, async () => {
      await db.runAsync(
        'INSERT INTO v2_authorization(key,authorization_revision,allow_l2_samples,allow_l3_memory,updated_at) VALUES(?,?,?,?,?) '
          + 'ON CONFLICT(key) DO UPDATE SET authorization_revision=excluded.authorization_revision,'
          + 'allow_l2_samples=excluded.allow_l2_samples,allow_l3_memory=excluded.allow_l3_memory,updated_at=excluded.updated_at',
        AUTHORIZATION_KEY, value.authorizationRevision, Number(value.allowL2Samples), Number(value.allowL3Memory), new Date().toISOString(),
      );
    });
  }

  async enqueueChange(input: {
    entityType: SyncV2EntityType;
    entityId: string;
    campusId: string | null;
    payload: unknown | null;
    deleted?: boolean;
    updatedAt?: string;
  }, connection?: SQLiteDatabase): Promise<SyncV2Envelope | null> {
    if (input.entityType === 'policy_version') throw new Error('policy_version 在手机端只读。');
    const authorization = await this.getAuthorization();
    if (input.entityType === 'episodic_sample' && !authorization.allowL2Samples) return null;
    if (input.entityType === 'l3_memory' && !authorization.allowL3Memory) return null;

    const db = connection ?? await this.database;
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    const storedPayload = input.entityType === 'course_catalog' && input.payload
      && typeof input.payload === 'object' && !Array.isArray(input.payload)
      && Array.isArray((input.payload as Record<string, unknown>).courses)
      ? {
        ...(input.payload as Record<string, unknown>),
        courses: ensureStableCourseIds((input.payload as { courses: Parameters<typeof ensureStableCourseIds>[0] }).courses),
      }
      : input.payload;
    let result: SyncV2Envelope | null = null;
    const enqueue = async () => {
      const entity = await db.getFirstAsync<{ revision: number }>(
        'SELECT revision FROM v2_entities WHERE entity_type=? AND entity_id=?', input.entityType, input.entityId,
      );
      const pending = await db.getFirstAsync<{ change_id: string; envelope_json: string }>(
        'SELECT change_id,envelope_json FROM v2_outbox WHERE entity_type=? AND entity_id=? AND status=? ORDER BY created_at DESC LIMIT 1',
        input.entityType, input.entityId, 'pending',
      );
      const rawPayload = input.deleted ? null : storedPayload;
      if (pending) {
        const current = JSON.parse(pending.envelope_json) as SyncV2Envelope;
        result = { ...mergePendingEnvelope(current, {
          campusId: input.campusId, deleted: input.deleted ?? false,
          payload: input.entityType === 'unified_event' && rawPayload && typeof rawPayload === 'object'
            ? redactUnifiedEventPayload(rawPayload as Record<string, unknown>) : rawPayload,
          updatedAt,
        }), changeId: createChangeId() };
        await db.runAsync('UPDATE v2_outbox SET change_id=?,envelope_json=? WHERE change_id=?',
          result.changeId, JSON.stringify(result), pending.change_id);
      } else {
        const baseRevision = entity?.revision ?? 0;
        const payload = input.entityType === 'unified_event' && rawPayload && typeof rawPayload === 'object'
          ? redactUnifiedEventPayload(rawPayload as Record<string, unknown>) : rawPayload;
        result = {
          schemaVersion: 2, changeId: createChangeId(), entityType: input.entityType,
          entityId: input.entityId, campusId: input.campusId, baseRevision,
          revision: baseRevision + 1, deleted: input.deleted ?? false, updatedAt,
          payload,
        };
        await db.runAsync(
          'INSERT INTO v2_outbox(change_id,entity_type,entity_id,base_revision,envelope_json,status,created_at) VALUES(?,?,?,?,?,?,?)',
          result.changeId, result.entityType, result.entityId, result.baseRevision, JSON.stringify(result), 'pending', updatedAt,
        );
      }
      const localPayload = input.deleted ? null : JSON.stringify(storedPayload);
      await db.runAsync(
        'INSERT INTO v2_entities(entity_type,entity_id,revision,snapshot_json,deleted,updated_at) VALUES(?,?,?,?,?,?) '
          + 'ON CONFLICT(entity_type,entity_id) DO UPDATE SET snapshot_json=excluded.snapshot_json,deleted=excluded.deleted,updated_at=excluded.updated_at',
        input.entityType, input.entityId, entity?.revision ?? 0, localPayload,
        Number(input.deleted ?? false), updatedAt,
      );
    };
    if (connection) await enqueue();
    else await runInTransaction(db, enqueue);
    return result;
  }

  async beginSending(authorization: SyncV2AuthorizationState): Promise<SyncV2Envelope[]> {
    const db = await this.database;
    const envelopes: SyncV2Envelope[] = [];
    await runInTransaction(db, async () => {
      const rows = await db.getAllAsync<{ change_id: string; envelope_json: string; status: string }>(
        'SELECT change_id,envelope_json,status FROM v2_outbox ORDER BY created_at',
      );
      const sendingEntities = new Set<string>();
      for (const row of rows) {
        const envelope = JSON.parse(row.envelope_json) as SyncV2Envelope;
        if (envelope.entityType === 'policy_version'
          || (envelope.entityType === 'episodic_sample' && !authorization.allowL2Samples)
          || (envelope.entityType === 'l3_memory' && !authorization.allowL3Memory)) continue;
        const entityKey = `${envelope.entityType}:${envelope.entityId}`;
        if (sendingEntities.has(entityKey)) continue;
        sendingEntities.add(entityKey);
        if (row.status === 'pending') {
          await db.runAsync('UPDATE v2_outbox SET status=? WHERE change_id=?', 'sending', row.change_id);
        }
        envelopes.push(envelope);
      }
    });
    return envelopes;
  }

  async restorePending(changeId: string): Promise<void> {
    const db = await this.database;
    await db.runAsync('UPDATE v2_outbox SET status=? WHERE change_id=?', 'pending', changeId);
  }

  async acknowledgeChange(changeId: string, revision: number): Promise<void> {
    const db = await this.database;
    await runInTransaction(db, () => this.acknowledgeWithin(db, changeId, revision));
  }

  async savePushConflict(envelope: SyncV2Envelope, receipt: Record<string, unknown>): Promise<void> {
    const db = await this.database;
    await runInTransaction(db, async () => {
      const conflictId = String(receipt.conflictId ?? envelope.changeId);
      await db.runAsync(
        'INSERT OR REPLACE INTO v2_conflicts(conflict_id,entity_type,entity_id,conflict_json,updated_at) VALUES(?,?,?,?,?)',
        conflictId, envelope.entityType, envelope.entityId, JSON.stringify({ envelope, receipt }), new Date().toISOString(),
      );
      await db.runAsync('DELETE FROM v2_outbox WHERE change_id=?', envelope.changeId);
    });
  }

  async applySnapshot(entities: SyncV2Envelope[], cursor: number): Promise<void> {
    const db = await this.database;
    await runInTransaction(db, async () => {
      for (const envelope of entities) await this.applyEnvelope(db, envelope);
      await this.saveCursor(db, cursor);
      await this.saveCursor(db, 1, BOOTSTRAPPED_KEY);
    });
  }

  async applyRemotePage(
    changes: Array<{ cursor: number; actorDeviceId: string; envelope: SyncV2Envelope }>,
    nextCursor: number,
    deviceId: string,
  ): Promise<void> {
    const db = await this.database;
    await runInTransaction(db, async () => {
      for (const change of changes) {
        const applied = await db.getFirstAsync<{ change_id: string }>(
          'SELECT change_id FROM v2_applied_change_ids WHERE change_id=?', change.envelope.changeId,
        );
        if (applied) continue;
        if (change.actorDeviceId === deviceId) {
          const pending = await db.getFirstAsync<{ change_id: string }>(
            'SELECT change_id FROM v2_outbox WHERE change_id=?', change.envelope.changeId,
          );
          if (pending) await this.acknowledgeWithin(db, change.envelope.changeId, change.envelope.revision);
          else await this.applyEnvelope(db, change.envelope);
        } else {
          await this.applyEnvelope(db, change.envelope);
        }
        await db.runAsync('INSERT OR IGNORE INTO v2_applied_change_ids(change_id,applied_at) VALUES(?,?)', change.envelope.changeId, new Date().toISOString());
      }
      await this.saveCursor(db, nextCursor);
      await this.saveCursor(db, 1, BOOTSTRAPPED_KEY);
    });
  }

  async getDeviceAppliedRevisions(): Promise<SyncV2DeviceAppliedRevision[]> {
    const db = await this.database;
    const rows = await db.getAllAsync<{
      entity_type: SyncV2EntityType;
      entity_id: string;
      device_applied_revision: number;
      applied_at: string;
    }>('SELECT entity_type,entity_id,device_applied_revision,applied_at FROM v2_device_applied_revisions ORDER BY entity_type,entity_id');
    return rows.map((row) => ({
      entityType: row.entity_type, entityId: row.entity_id,
      deviceAppliedRevision: row.device_applied_revision, appliedAt: row.applied_at,
    }));
  }

  async listProposalReceipts(): Promise<SyncV2ProposalReceipt[]> {
    const db = await this.database;
    const rows = await db.getAllAsync<{ receipt_json: string }>(
      'SELECT receipt_json FROM v2_proposal_receipts ORDER BY created_at',
    );
    return rows.map((row) => JSON.parse(row.receipt_json) as SyncV2ProposalReceipt);
  }

  async saveProposalReceipt(deviceId: string, receipt: SyncV2ProposalReceipt): Promise<void> {
    const db = await this.database;
    const serialized = JSON.stringify(receipt);
    await runInTransaction(db, async () => {
      await db.runAsync(
        'INSERT OR IGNORE INTO v2_proposal_receipts(device_id,run_id,proposal_id,status,request_hash,receipt_json,created_at) VALUES(?,?,?,?,?,?,?)',
        deviceId, receipt.runId, receipt.proposalId, receipt.status, await hashText(serialized), serialized, new Date().toISOString(),
      );
      if (receipt.status === 'accepted' || receipt.status === 'rejected' || receipt.status === 'applied' || receipt.status === 'superseded') {
        const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM client_state WHERE key=?', 'sg_v2_evolution_proposals');
        if (row) {
          const proposals = JSON.parse(row.value) as Array<Record<string, unknown>>;
          const status = receipt.status === 'applied' ? 'accepted' : receipt.status === 'superseded' ? 'rejected' : receipt.status;
          const updated = proposals.map((proposal) => proposal.id === receipt.proposalId
            ? { ...proposal, status, resolvedAt: new Date().toISOString() } : proposal);
          await db.runAsync('UPDATE client_state SET value=? WHERE key=?', JSON.stringify(updated), 'sg_v2_evolution_proposals');
        }
      }
    });
  }

  async saveServerConflicts(items: Array<Record<string, unknown>>): Promise<void> {
    const db = await this.database;
    await runInTransaction(db, async () => {
      await db.runAsync('DELETE FROM v2_conflicts');
      for (const item of items) {
        if (typeof item.conflictId !== 'string' || typeof item.entityType !== 'string' || typeof item.entityId !== 'string') continue;
        await db.runAsync(
          'INSERT OR REPLACE INTO v2_conflicts(conflict_id,entity_type,entity_id,conflict_json,updated_at) VALUES(?,?,?,?,?)',
          item.conflictId, item.entityType, item.entityId, JSON.stringify(item),
          typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
        );
      }
    });
  }

  async clearConflict(conflictId: string): Promise<void> {
    const db = await this.database;
    await db.runAsync('DELETE FROM v2_conflicts WHERE conflict_id=?', conflictId);
  }

  async getEntity(entityType: SyncV2EntityType, entityId: string): Promise<{
    revision: number; payload: unknown | null; deleted: boolean; updatedAt: string;
  } | null> {
    const db = await this.database;
    const row = await db.getFirstAsync<{
      revision: number; snapshot_json: string | null; deleted: number; updated_at: string;
    }>('SELECT revision,snapshot_json,deleted,updated_at FROM v2_entities WHERE entity_type=? AND entity_id=?', entityType, entityId);
    return row ? {
      revision: row.revision, payload: row.snapshot_json ? JSON.parse(row.snapshot_json) : null,
      deleted: row.deleted === 1, updatedAt: row.updated_at,
    } : null;
  }

  async listConflicts(): Promise<Array<{ conflictId: string; entityType: SyncV2EntityType; entityId: string; conflict: unknown; updatedAt: string }>> {
    const db = await this.database;
    const rows = await db.getAllAsync<{ conflict_id: string; entity_type: SyncV2EntityType; entity_id: string; conflict_json: string; updated_at: string }>(
      'SELECT conflict_id,entity_type,entity_id,conflict_json,updated_at FROM v2_conflicts ORDER BY updated_at DESC',
    );
    return rows.map((row) => ({ conflictId: row.conflict_id, entityType: row.entity_type, entityId: row.entity_id,
      conflict: JSON.parse(row.conflict_json), updatedAt: row.updated_at }));
  }

  async listRunSummaries(): Promise<Array<{ runId: string; revision: number; payload: unknown; updatedAt: string }>> {
    const db = await this.database;
    const rows = await db.getAllAsync<{ entity_id: string; revision: number; snapshot_json: string; updated_at: string }>(
      "SELECT entity_id,revision,snapshot_json,updated_at FROM v2_entities WHERE entity_type='run_summary' AND deleted=0 ORDER BY updated_at DESC",
    );
    return rows.map((row) => ({ runId: row.entity_id, revision: row.revision, payload: JSON.parse(row.snapshot_json), updatedAt: row.updated_at }));
  }

  async listPolicyVersions() {
    const db = await this.database;
    const rows = await db.getAllAsync<{ entity_id: string; revision: number; snapshot_json: string; updated_at: string }>(
      "SELECT entity_id,revision,snapshot_json,updated_at FROM v2_entities WHERE entity_type='policy_version' AND deleted=0 ORDER BY updated_at DESC",
    );
    return rows.map((row) => ({ entityId: row.entity_id, revision: row.revision,
      payload: JSON.parse(row.snapshot_json) as unknown, updatedAt: row.updated_at }));
  }

  async saveConflictEntity(envelope: SyncV2Envelope): Promise<void> {
    const db = await this.database;
    await runInTransaction(db, () => this.applyEnvelope(db, envelope));
  }

  private async applyEnvelope(db: SQLiteDatabase, envelope: SyncV2Envelope): Promise<void> {
    const local = await db.getFirstAsync<{ snapshot_json: string | null }>(
      'SELECT snapshot_json FROM v2_entities WHERE entity_type=? AND entity_id=?', envelope.entityType, envelope.entityId,
    );
    const localPayload = local?.snapshot_json ? JSON.parse(local.snapshot_json) as Record<string, unknown> : null;
    let payload = envelope.entityType === 'unified_event' && envelope.payload && typeof envelope.payload === 'object'
      ? preserveLocalEventCredential(envelope.payload as Record<string, unknown>, localPayload)
      : envelope.payload;
    let updatedAt = envelope.updatedAt;
    if ((envelope.entityType === 'unified_event' || envelope.entityType === 'scheduled_block')
      && payload && typeof payload === 'object') {
      updatedAt = ensureIsoTimestamp((payload as Record<string, unknown>).updatedAt, envelope.updatedAt);
      payload = { ...payload, updatedAt };
    }
    const normalizedEnvelope = updatedAt === envelope.updatedAt
      ? envelope : { ...envelope, updatedAt };
    await this.saveEntity(db, {
      entityType: normalizedEnvelope.entityType, entityId: normalizedEnvelope.entityId, revision: normalizedEnvelope.revision,
      payload, deleted: normalizedEnvelope.deleted, updatedAt: normalizedEnvelope.updatedAt,
    });
    await this.applyBusinessEnvelope(db, normalizedEnvelope, payload);
    await db.runAsync(
      'INSERT INTO v2_device_applied_revisions(entity_type,entity_id,device_applied_revision,applied_at) VALUES(?,?,?,?) '
        + 'ON CONFLICT(entity_type,entity_id) DO UPDATE SET device_applied_revision=MAX(device_applied_revision,excluded.device_applied_revision),applied_at=excluded.applied_at',
      envelope.entityType, envelope.entityId, envelope.revision, new Date().toISOString(),
    );
  }

  private async acknowledgeWithin(db: SQLiteDatabase, changeId: string, revision: number): Promise<void> {
    const row = await db.getFirstAsync<{ entity_type: SyncV2EntityType; entity_id: string; envelope_json: string }>(
      'SELECT entity_type,entity_id,envelope_json FROM v2_outbox WHERE change_id=?', changeId,
    );
    if (!row) return;
    const envelope = JSON.parse(row.envelope_json) as SyncV2Envelope;
    const local = await db.getFirstAsync<{ snapshot_json: string | null }>(
      'SELECT snapshot_json FROM v2_entities WHERE entity_type=? AND entity_id=?', row.entity_type, row.entity_id,
    );
    const localPayload = local?.snapshot_json ? JSON.parse(local.snapshot_json) as Record<string, unknown> : null;
    const acknowledgedPayload = envelope.entityType === 'unified_event' && envelope.payload && typeof envelope.payload === 'object'
      ? preserveLocalEventCredential(envelope.payload as Record<string, unknown>, localPayload)
      : envelope.payload;
    await this.saveEntity(db, {
      entityType: envelope.entityType, entityId: envelope.entityId, revision,
      payload: acknowledgedPayload, deleted: envelope.deleted, updatedAt: envelope.updatedAt,
    });
    await db.runAsync('DELETE FROM v2_outbox WHERE change_id=?', changeId);
    const pending = await db.getAllAsync<{ change_id: string; envelope_json: string }>(
      'SELECT change_id,envelope_json FROM v2_outbox WHERE entity_type=? AND entity_id=? AND status=?',
      envelope.entityType, envelope.entityId, 'pending',
    );
    for (const queued of pending) {
      const next = JSON.parse(queued.envelope_json) as SyncV2Envelope;
      next.baseRevision = revision;
      next.revision = revision + 1;
      await db.runAsync('UPDATE v2_outbox SET base_revision=?,envelope_json=? WHERE change_id=?', revision, JSON.stringify(next), queued.change_id);
    }
    await db.runAsync(
      'INSERT INTO v2_device_applied_revisions(entity_type,entity_id,device_applied_revision,applied_at) VALUES(?,?,?,?) '
        + 'ON CONFLICT(entity_type,entity_id) DO UPDATE SET device_applied_revision=MAX(device_applied_revision,excluded.device_applied_revision),applied_at=excluded.applied_at',
      envelope.entityType, envelope.entityId, revision, new Date().toISOString(),
    );
    await db.runAsync(
      'INSERT OR IGNORE INTO v2_applied_change_ids(change_id,applied_at) VALUES(?,?)',
      changeId, new Date().toISOString(),
    );
  }

  private async saveEntity(db: SQLiteDatabase, entity: {
    entityType: SyncV2EntityType; entityId: string; revision: number;
    payload: unknown | null; deleted: boolean; updatedAt: string;
  }): Promise<void> {
    await db.runAsync(
      'INSERT INTO v2_entities(entity_type,entity_id,revision,snapshot_json,deleted,updated_at) VALUES(?,?,?,?,?,?) '
        + 'ON CONFLICT(entity_type,entity_id) DO UPDATE SET revision=excluded.revision,snapshot_json=excluded.snapshot_json,deleted=excluded.deleted,updated_at=excluded.updated_at',
      entity.entityType, entity.entityId, entity.revision, entity.payload === null ? null : JSON.stringify(entity.payload),
      Number(entity.deleted), entity.updatedAt,
    );
  }

  private async applyBusinessEnvelope(db: SQLiteDatabase, envelope: SyncV2Envelope, payload: unknown | null): Promise<void> {
    const readState = async (key: string) => {
      const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM client_state WHERE key=?', key);
      return row ? JSON.parse(row.value) : null;
    };
    const saveState = (key: string, value: unknown) => db.runAsync(
      'INSERT INTO client_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
    const value = payload && typeof payload === 'object' ? payload as Record<string, any> : null;
    if (envelope.entityType === 'campus_v2') {
      const campuses = (await readState('sg_v2_campuses') ?? []) as Array<Record<string, unknown>>;
      const next = campuses.filter((campus) => campus.id !== envelope.entityId);
      if (!envelope.deleted && value) next.push(value);
      await saveState('sg_v2_campuses', next);
      const tombstones = (await readState('sg_v2_campus_tombstones') ?? []) as string[];
      await saveState('sg_v2_campus_tombstones', envelope.deleted
        ? [...new Set([...tombstones, envelope.entityId])] : tombstones.filter((id) => id !== envelope.entityId));
    } else if (envelope.entityType === 'course_catalog') {
      const key = 'course-catalog-custom:v2-' + envelope.entityId;
      if (envelope.deleted) await db.runAsync('DELETE FROM drafts WHERE key=?', key);
      else await db.runAsync('INSERT INTO drafts(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
        key, JSON.stringify(Array.isArray(value?.courses) ? value.courses : []), envelope.updatedAt);
    } else if (envelope.entityType === 'unified_event') {
      if (envelope.deleted || !value) await db.runAsync('DELETE FROM events WHERE id=?', envelope.entityId);
      else await db.runAsync('INSERT INTO events(id,category,completed,deadline_iso,updated_at,snapshot_json) VALUES(?,?,?,?,?,?) '
        + 'ON CONFLICT(id) DO UPDATE SET category=excluded.category,completed=excluded.completed,deadline_iso=excluded.deadline_iso,updated_at=excluded.updated_at,snapshot_json=excluded.snapshot_json',
        envelope.entityId, String(value.category ?? 'errand'), Number(value.completed === true), typeof value.deadlineIso === 'string' ? value.deadlineIso : null, envelope.updatedAt, JSON.stringify(value));
    } else if (envelope.entityType === 'scheduled_block') {
      if (envelope.deleted || !value) await db.runAsync('DELETE FROM scheduled_blocks WHERE id=?', envelope.entityId);
      else await db.runAsync('INSERT INTO scheduled_blocks(id,event_id,date,start_min,end_min,status,updated_at,snapshot_json) VALUES(?,?,?,?,?,?,?,?) '
        + 'ON CONFLICT(id) DO UPDATE SET event_id=excluded.event_id,date=excluded.date,start_min=excluded.start_min,end_min=excluded.end_min,status=excluded.status,updated_at=excluded.updated_at,snapshot_json=excluded.snapshot_json',
        envelope.entityId, String(value.eventId), String(value.date), Number(value.startMin), Number(value.endMin), String(value.status), envelope.updatedAt, JSON.stringify(value));
    } else if (envelope.entityType === 'day_override') {
      const items = (await readState('sg_v2_day_overrides') ?? []) as Array<Record<string, unknown>>;
      const next = items.filter((item) => item.id !== envelope.entityId);
      if (!envelope.deleted && value) next.push(value);
      await saveState('sg_v2_day_overrides', next);
    } else if (envelope.entityType === 'rest_rules') {
      if (envelope.deleted) await db.runAsync('DELETE FROM client_state WHERE key=?', 'sg_v2_rest_rules');
      else if (value) {
        const { id: _id, campusId: _campusId, ...rules } = value;
        await saveState('sg_v2_rest_rules', rules);
      }
    } else if (envelope.entityType === 'episodic_sample') {
      if (envelope.deleted || !value) {
        await db.runAsync('DELETE FROM episodic_samples WHERE id=?', envelope.entityId);
        return;
      }
      await db.runAsync('INSERT INTO episodic_samples(id,kind,campus_id,mobility_id,expected_min,actual_min,is_incident,is_outlier,recorded_at,snapshot_json) VALUES(?,?,?,?,?,?,?,?,?,?) '
        + 'ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,campus_id=excluded.campus_id,mobility_id=excluded.mobility_id,expected_min=excluded.expected_min,actual_min=excluded.actual_min,is_incident=excluded.is_incident,is_outlier=excluded.is_outlier,recorded_at=excluded.recorded_at,snapshot_json=excluded.snapshot_json',
        envelope.entityId, String(value.kind), String(value.campusId), value.mobilityId ?? null, Number(value.expectedMin), Number(value.actualMin), Number(value.isIncident === true), Number(value.isOutlier === true), String(value.recordedAt ?? envelope.updatedAt), JSON.stringify(value));
    } else if (envelope.entityType === 'l3_memory') {
      const memories = (await readState('sg_v2_l3_memories') ?? []) as Array<Record<string, unknown>>;
      const next = memories.filter((item) => item.id !== envelope.entityId);
      if (!envelope.deleted && value) next.push(value);
      await saveState('sg_v2_l3_memories', next);
    }
  }

  private async saveCursor(db: SQLiteDatabase, cursor: number, key = CURSOR_KEY): Promise<void> {
    await db.runAsync(
      'INSERT INTO v2_cursor(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
      key, String(cursor), new Date().toISOString(),
    );
  }
}

function createChangeId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `v2-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function hashText(value: string): Promise<string> {
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return value;
}
