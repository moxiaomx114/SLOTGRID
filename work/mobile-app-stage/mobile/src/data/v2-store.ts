import type { SQLiteDatabase } from 'expo-sqlite';

import { getDatabase, runInTransaction } from './database';
import {
  loadClientState,
  saveClientState,
} from './repository';
import { DEFAULT_CAMPUS_PROFILES_V2 } from '../domain/campus-v2';
import {
  DEFAULT_MOBILITY_PROFILES,
  SG_V2_STORAGE_KEYS,
  type ActiveTripExecution,
  type AppPrefsV2,
  type CampusProfileV2,
  type CustomPhrase,
  type CustomPhraseKind,
  type DayOverride,
  type EpisodicSample,
  type EpisodicSampleKind,
  type EvolutionProposal,
  type L3AtomicMemory,
  type MobilityProfile,
  type RestRules,
  type ScheduledBlock,
  type ScheduleUndoEntry,
  type UnifiedEvent,
} from '../domain/contracts';
import { normalizeIsoDate } from '../domain/schedule-intelligence';
import { classifyEpisodicOutlier } from '../domain/mobility-v2';
import { summarizeEpisodicSamples } from '../domain/evolution-v2';
import { restoreBlocksAfterScheduleUndo } from '../domain/slots-v2';
import { SqliteSyncV2Store } from './sync-v2-store.ts';
import type { SyncV2Api, SyncV2Summary } from './sync-v2-engine.ts';

export async function createSyncV2StorageBridge(): Promise<SqliteSyncV2Store> {
  const { SqliteSyncV2Store: Store } = await import('./sync-v2-store.ts');
  return new Store();
}

export async function enqueueSyncV2Entity(
  input: Parameters<SqliteSyncV2Store['enqueueChange']>[0],
) {
  const bridge = await createSyncV2StorageBridge();
  return bridge.enqueueChange(input);
}

export async function synchronizeStoredV2(
  api: SyncV2Api,
  credentials: { deviceId: string },
  options: { authorization?: { expectedRevision: number; allowL2Samples: boolean; allowL3Memory: boolean } } = {},
): Promise<SyncV2Summary> {
  const [{ SqliteSyncV2Store: Store }, { synchronizeV2 }] = await Promise.all([
    import('./sync-v2-store.ts'),
    import('./sync-v2-engine.ts'),
  ]);
  return synchronizeV2(new Store(), api, credentials, options);
}

function inStoreTransaction<T>(db: SQLiteDatabase, connection: SQLiteDatabase | undefined, operation: () => Promise<T>) {
  return connection ? operation() : runInTransaction(db, operation);
}

const now = () => new Date().toISOString();

export function ensureIsoTimestamp(value: unknown, fallback?: string): string {
  for (const candidate of [value, fallback]) {
    if (typeof candidate === 'string' && candidate.trim() && Number.isFinite(Date.parse(candidate))) {
      return candidate;
    }
  }
  return now();
}

function eventWithUpdatedAt(snapshotJson: string, updatedAt: string): UnifiedEvent {
  const event = JSON.parse(snapshotJson) as UnifiedEvent;
  return { ...event, updatedAt: ensureIsoTimestamp(event.updatedAt, updatedAt) };
}

function blockWithUpdatedAt(snapshotJson: string, updatedAt: string): ScheduledBlock {
  const block = JSON.parse(snapshotJson) as ScheduledBlock;
  return { ...block, updatedAt: ensureIsoTimestamp(block.updatedAt, updatedAt) };
}

const incidentDefaults = [
  '导师临时叫去办公室',
  '忘带实验报告回寝',
  '驿站爆满排队',
  '突发小雨',
];
const lazyDefaults = [
  '今天好累少排一半',
  '下午不想动',
  '写实验报告60分再去取快递',
  '每天背单词30分',
];
const legacyLazyDefaults = [
  '今天好累少排一半',
  '下午不想动',
  '把高数真题挪到明天',
  '给晚上留 2 小时摸鱼',
];

export const DEFAULT_APP_PREFS_V2: AppPrefsV2 = {
  allowLanSync: false,
  theme: 'day',
  motion: 'full',
  haptic: true,
  sound: false,
  notifications: false,
  autoClassView: true,
  liveReminderEnabled: true,
  floatingCapsuleEnabled: false,
  mapView: '2.5d',
  season: 'summer',
  periodShiftMin: 0,
  minGapThresholdMin: 25,
  guideDismissed: false,
  activeCampusId: DEFAULT_CAMPUS_PROFILES_V2[0]?.id ?? '',
  activeMobilityId: 'walk',
};

export const DEFAULT_REST_RULES: RestRules = {
  pressure: 'balanced',
  lunchStart: '12:00',
  lunchEnd: '13:15',
  quietStart: '23:00',
  quietEnd: '06:30',
  maxConsecutiveBlocks: 3,
};

export type EpisodicSampleFilters = {
  campusId?: string;
  kind?: EpisodicSampleKind;
  excludeIncidents?: boolean;
  excludeOutliers?: boolean;
};

export type ClearEpisodicSampleOptions = {
  campusId?: string;
  onlyExcluded?: boolean;
};

type SampleInput = Omit<EpisodicSample, 'isOutlier'> & { isOutlier?: boolean };

export async function listEvents(connection?: SQLiteDatabase): Promise<UnifiedEvent[]> {
  const db = connection ?? await getDatabase();
  return inStoreTransaction(db, connection, async () => {
    const rows = await db.getAllAsync<{ snapshot_json: string; updated_at: string }>(
      'SELECT snapshot_json,updated_at FROM events ORDER BY updated_at DESC, id',
    );
    return rows.map((row) => eventWithUpdatedAt(row.snapshot_json, row.updated_at));
  });
}

export async function upsertEvent(event: UnifiedEvent, connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    const normalized = { ...event, updatedAt: ensureIsoTimestamp(event.updatedAt) };
    await writeEvent(db, normalized);
    await new SqliteSyncV2Store(db).enqueueChange({ entityType: 'unified_event', entityId: normalized.id,
      campusId: normalized.campusId ?? null, payload: normalized, updatedAt: normalized.updatedAt }, db);
  });
}

export async function deleteEvent(id: string, connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    const eventRow = await db.getFirstAsync<{ snapshot_json: string; updated_at: string }>('SELECT snapshot_json,updated_at FROM events WHERE id=?', id);
    const blocks = await db.getAllAsync<{ id: string; snapshot_json: string; updated_at: string }>('SELECT id,snapshot_json,updated_at FROM scheduled_blocks WHERE event_id=?', id);
    await db.runAsync('DELETE FROM events WHERE id=?', id);
    await db.runAsync('DELETE FROM scheduled_blocks WHERE event_id=?', id);
    const campusId = eventRow ? eventWithUpdatedAt(eventRow.snapshot_json, eventRow.updated_at).campusId ?? null : null;
    const updatedAt = now();
    const sync = new SqliteSyncV2Store(db);
    await sync.enqueueChange({ entityType: 'unified_event', entityId: id, campusId, payload: null, deleted: true, updatedAt }, db);
    for (const row of blocks) {
      const block = blockWithUpdatedAt(row.snapshot_json, row.updated_at);
      await sync.enqueueChange({ entityType: 'scheduled_block', entityId: row.id,
        campusId: block.campusId ?? campusId, payload: null, deleted: true, updatedAt }, db);
    }
  });
}

export async function deleteHabitScheduleEvent(id: string, connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    const row = await db.getFirstAsync<{ snapshot_json: string }>(
      'SELECT snapshot_json FROM events WHERE id=?', id,
    );
    if (!row) return;
    const event = JSON.parse(row.snapshot_json) as UnifiedEvent;
    await db.runAsync('DELETE FROM events WHERE id=?', id);
    await new SqliteSyncV2Store(db).enqueueChange({ entityType: 'unified_event', entityId: id,
      campusId: event.campusId ?? null, payload: null, deleted: true, updatedAt: now() }, db);
  });
}

export async function setEventCompleted(id: string, completed: boolean): Promise<void> {
  const db = await getDatabase();
  await runInTransaction(db, async () => {
    const row = await db.getFirstAsync<{ snapshot_json: string; updated_at: string }>('SELECT snapshot_json,updated_at FROM events WHERE id=?', id);
    if (!row) return;
    const event = eventWithUpdatedAt(row.snapshot_json, row.updated_at);
    const updated = { ...event, completed, updatedAt: now() };
    await writeEvent(db, updated);
    await new SqliteSyncV2Store(db).enqueueChange({ entityType: 'unified_event', entityId: id,
      campusId: updated.campusId ?? null, payload: updated, updatedAt: updated.updatedAt }, db);
  });
}

export type CompleteFocusSessionInput = {
  eventId: string;
  date: string;
  blockId?: string | null;
  recordSample: boolean;
  sample?: SampleInput;
};

export async function completeFocusSession(input: CompleteFocusSessionInput): Promise<{
  events: UnifiedEvent[];
  scheduledBlocks: ScheduledBlock[];
  sampleSummary: ReturnType<typeof summarizeEpisodicSamples> | null;
}> {
  const date = strictIsoDate(input.date);
  const db = await getDatabase();
  return runInTransaction(db, async () => {
    const eventRow = await db.getFirstAsync<{ snapshot_json: string; updated_at: string }>(
      'SELECT snapshot_json,updated_at FROM events WHERE id=?', input.eventId,
    );
    if (!eventRow) throw new Error('待办事件不存在。');
    const event = eventWithUpdatedAt(eventRow.snapshot_json, eventRow.updated_at);
    const recurring = event.category === 'cycle' || event.category === 'habit';
    const updatedEvent = { ...event, completed: recurring ? false : true,
      lastCompletedDate: recurring ? date : event.lastCompletedDate ?? null, updatedAt: now() };
    await writeEvent(db, updatedEvent);
    const sync = new SqliteSyncV2Store(db);
    await sync.enqueueChange({ entityType: 'unified_event', entityId: updatedEvent.id,
      campusId: updatedEvent.campusId ?? null, payload: updatedEvent, updatedAt: updatedEvent.updatedAt }, db);

    if (input.blockId) {
      const blockRow = await db.getFirstAsync<{ snapshot_json: string; updated_at: string }>(
        'SELECT snapshot_json,updated_at FROM scheduled_blocks WHERE id=? AND date=?', input.blockId, date,
      );
      if (blockRow) {
        const block = blockWithUpdatedAt(blockRow.snapshot_json, blockRow.updated_at);
        if (block.eventId === event.id) {
          const done = { ...block, status: 'done' as const, updatedAt: now() };
          await writeScheduledBlock(db, done, date);
          await sync.enqueueChange({ entityType: 'scheduled_block', entityId: done.id,
            campusId: done.campusId ?? event.campusId ?? null, payload: done, updatedAt: done.updatedAt }, db);
        }
      }
    }

    if (input.recordSample && input.sample) {
      const sample = { ...input.sample, eventId: input.eventId, isIncident: false };
      const record = { ...sample, isOutlier: classifyEpisodicOutlier(sample.expectedMin, sample.actualMin) };
      await db.runAsync(
        'INSERT INTO episodic_samples(id,kind,campus_id,mobility_id,expected_min,actual_min,'
          + 'is_incident,is_outlier,recorded_at,snapshot_json) VALUES(?,?,?,?,?,?,?,?,?,?) '
          + 'ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,campus_id=excluded.campus_id,'
          + 'mobility_id=excluded.mobility_id,expected_min=excluded.expected_min,'
          + 'actual_min=excluded.actual_min,is_incident=excluded.is_incident,'
          + 'is_outlier=excluded.is_outlier,recorded_at=excluded.recorded_at,'
          + 'snapshot_json=excluded.snapshot_json',
        record.id, record.kind, record.campusId, record.mobilityId, record.expectedMin,
        record.actualMin, 0, Number(record.isOutlier), record.recordedAt, JSON.stringify(record),
      );
      await sync.enqueueChange({ entityType: 'episodic_sample', entityId: record.id,
        campusId: record.campusId, payload: record, updatedAt: record.recordedAt }, db);
    }

    const eventRows = await db.getAllAsync<{ snapshot_json: string; updated_at: string }>(
      'SELECT snapshot_json,updated_at FROM events ORDER BY updated_at DESC, id',
    );
    const blockRows = await db.getAllAsync<{ snapshot_json: string; updated_at: string }>(
      'SELECT snapshot_json,updated_at FROM scheduled_blocks ORDER BY date, start_min, id',
    );
    const events = eventRows.map((row) => eventWithUpdatedAt(row.snapshot_json, row.updated_at));
    const scheduledBlocks = blockRows.map((row) => blockWithUpdatedAt(row.snapshot_json, row.updated_at));
    const sampleRows = await db.getAllAsync<{ snapshot_json: string }>(
      'SELECT snapshot_json FROM episodic_samples ORDER BY recorded_at DESC, id',
    );
    const samples = sampleRows.map(({ snapshot_json }) => JSON.parse(snapshot_json) as EpisodicSample);
    const campusId = input.sample?.campusId ?? event.campusId ?? '';
    return {
      events,
      scheduledBlocks,
      sampleSummary: input.recordSample ? summarizeEpisodicSamples(samples, campusId) : null,
    };
  });
}

export async function listScheduledBlocks(date?: string, connection?: SQLiteDatabase): Promise<ScheduledBlock[]> {
  const normalizedDate = date === undefined ? undefined : strictIsoDate(date);
  const db = connection ?? await getDatabase();
  return inStoreTransaction(db, connection, async () => {
    const rows = normalizedDate === undefined
      ? await db.getAllAsync<{ snapshot_json: string; updated_at: string }>(
        'SELECT snapshot_json,updated_at FROM scheduled_blocks ORDER BY date, start_min, id',
      )
      : await db.getAllAsync<{ snapshot_json: string; updated_at: string }>(
        'SELECT snapshot_json,updated_at FROM scheduled_blocks WHERE date=? ORDER BY start_min, id',
        normalizedDate,
      );
    return rows.map((row) => blockWithUpdatedAt(row.snapshot_json, row.updated_at));
  });
}

export async function upsertScheduledBlock(block: ScheduledBlock, connection?: SQLiteDatabase): Promise<void> {
  const date = strictIsoDate(block.date);
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    const normalized = { ...block, updatedAt: ensureIsoTimestamp(block.updatedAt) };
    await writeScheduledBlock(db, normalized, date);
    await new SqliteSyncV2Store(db).enqueueChange({ entityType: 'scheduled_block', entityId: normalized.id,
      campusId: normalized.campusId ?? null, payload: normalized, updatedAt: normalized.updatedAt }, db);
  });
}

export async function deleteScheduledBlock(id: string, connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    const row = await db.getFirstAsync<{ snapshot_json: string; updated_at: string }>('SELECT snapshot_json,updated_at FROM scheduled_blocks WHERE id=?', id);
    await db.runAsync('DELETE FROM scheduled_blocks WHERE id=?', id);
    const block = row ? blockWithUpdatedAt(row.snapshot_json, row.updated_at) : null;
    await new SqliteSyncV2Store(db).enqueueChange({ entityType: 'scheduled_block', entityId: id,
      campusId: block?.campusId ?? null, payload: null, deleted: true, updatedAt: now() }, db);
  });
}

export async function replaceScheduledBlocksForDate(
  date: string,
  blocks: ScheduledBlock[],
  connection?: SQLiteDatabase,
): Promise<void> {
  const normalizedDate = strictIsoDate(date);
  const seenIds = new Set<string>();
  for (const block of blocks) {
    if (strictIsoDate(block.date) !== normalizedDate) {
      throw new Error('待替换的积木必须属于指定日期。');
    }
    if (seenIds.has(block.id)) throw new Error('同一日期不能包含重复的积木编号。');
    seenIds.add(block.id);
  }

  const db = connection ?? await getDatabase();
  const replace = async () => {
    const previous = await db.getAllAsync<{ id: string; snapshot_json: string; updated_at: string }>(
      'SELECT id,snapshot_json,updated_at FROM scheduled_blocks WHERE date=?', normalizedDate);
    const nextIds = new Set(blocks.map((block) => block.id));
    const sync = new SqliteSyncV2Store(db);
    await db.runAsync('DELETE FROM scheduled_blocks WHERE date=?', normalizedDate);
    for (const row of previous) if (!nextIds.has(row.id)) {
      const oldBlock = blockWithUpdatedAt(row.snapshot_json, row.updated_at);
      await sync.enqueueChange({ entityType: 'scheduled_block', entityId: row.id, campusId: oldBlock.campusId ?? null,
        payload: null, deleted: true, updatedAt: now() }, db);
    }
    for (const block of blocks) {
      const normalized = { ...block, updatedAt: ensureIsoTimestamp(block.updatedAt) };
      await writeScheduledBlock(db, normalized, normalizedDate);
      await sync.enqueueChange({ entityType: 'scheduled_block', entityId: normalized.id, campusId: normalized.campusId ?? null,
        payload: normalized, updatedAt: normalized.updatedAt }, db);
    }
  };
  if (connection) await replace();
  else await runInTransaction(db, replace);
}

export async function recordEpisodicSample(sample: SampleInput): Promise<void> {
  const record: EpisodicSample = {
    ...sample,
    isOutlier: classifyEpisodicOutlier(sample.expectedMin, sample.actualMin, sample.completionState),
  };
  const db = await getDatabase();
  await runInTransaction(db, async () => {
    await db.runAsync(
      'INSERT INTO episodic_samples(id,kind,campus_id,mobility_id,expected_min,actual_min,'
        + 'is_incident,is_outlier,recorded_at,snapshot_json) VALUES(?,?,?,?,?,?,?,?,?,?) '
        + 'ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,campus_id=excluded.campus_id,'
        + 'mobility_id=excluded.mobility_id,expected_min=excluded.expected_min,'
        + 'actual_min=excluded.actual_min,is_incident=excluded.is_incident,'
        + 'is_outlier=excluded.is_outlier,recorded_at=excluded.recorded_at,'
        + 'snapshot_json=excluded.snapshot_json',
      record.id, record.kind, record.campusId, record.mobilityId,
      record.expectedMin, record.actualMin, Number(record.isIncident),
      Number(record.isOutlier), record.recordedAt, JSON.stringify(record),
    );
    await new SqliteSyncV2Store(db).enqueueChange({ entityType: 'episodic_sample', entityId: record.id,
      campusId: record.campusId, payload: record, updatedAt: record.recordedAt }, db);
  });
}

export async function listEpisodicSamples(
  filters: EpisodicSampleFilters = {},
): Promise<EpisodicSample[]> {
  const clauses: string[] = [];
  const parameters: string[] = [];
  if (filters.campusId !== undefined) {
    clauses.push('campus_id=?');
    parameters.push(filters.campusId);
  }
  if (filters.kind !== undefined) {
    clauses.push('kind=?');
    parameters.push(filters.kind);
  }
  if (filters.excludeIncidents) clauses.push('is_incident=0');
  if (filters.excludeOutliers) clauses.push('is_outlier=0');
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';

  const db = await getDatabase();
  return runInTransaction(db, async () => {
    const rows = await db.getAllAsync<{ snapshot_json: string }>(
      `SELECT snapshot_json FROM episodic_samples${where} ORDER BY recorded_at DESC, id`,
      ...parameters,
    );
    return rows.map(({ snapshot_json }) => JSON.parse(snapshot_json) as EpisodicSample);
  });
}

export async function deleteEpisodicSample(id: string): Promise<boolean> {
  const db = await getDatabase();
  return runInTransaction(db, async () => {
    const row = await db.getFirstAsync<{ campus_id: string }>('SELECT campus_id FROM episodic_samples WHERE id=?', id);
    const result = await db.runAsync('DELETE FROM episodic_samples WHERE id=?', id);
    if (result.changes > 0 && row) await new SqliteSyncV2Store(db).enqueueChange({
      entityType: 'episodic_sample', entityId: id, campusId: row.campus_id,
      payload: null, deleted: true, updatedAt: now(),
    }, db);
    return result.changes > 0;
  });
}

export async function clearEpisodicSamples(
  { campusId, onlyExcluded }: ClearEpisodicSampleOptions = {},
): Promise<number> {
  const clauses: string[] = [];
  const parameters: string[] = [];
  if (campusId !== undefined) {
    clauses.push('campus_id=?');
    parameters.push(campusId);
  }
  if (onlyExcluded === true) clauses.push('(is_incident=1 OR is_outlier=1)');
  const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
  const db = await getDatabase();
  return runInTransaction(db, async () => {
    const samples = await db.getAllAsync<{ id: string; campus_id: string }>(
      'SELECT id,campus_id FROM episodic_samples' + where, ...parameters);
    const result = await db.runAsync('DELETE FROM episodic_samples' + where, ...parameters);
    const sync = new SqliteSyncV2Store(db);
    for (const sample of samples) await sync.enqueueChange({ entityType: 'episodic_sample',
      entityId: sample.id, campusId: sample.campus_id, payload: null, deleted: true, updatedAt: now() }, db);
    return result.changes;
  });
}

export async function listCustomPhrases(kind?: CustomPhraseKind, connection?: SQLiteDatabase): Promise<CustomPhrase[]> {
  const db = connection ?? await getDatabase();
  return inStoreTransaction(db, connection, async () => {
    if (kind === undefined || kind === 'incident') await seedBuiltins(db, 'incident', incidentDefaults);
    if (kind === undefined || kind === 'lazy') await seedBuiltins(db, 'lazy', lazyDefaults);
    const rows = kind === undefined
      ? await db.getAllAsync<CustomPhraseRow>(
        'SELECT * FROM custom_phrases WHERE deleted=0 ORDER BY kind, builtin DESC, created_at, id',
      )
      : await db.getAllAsync<CustomPhraseRow>(
        'SELECT * FROM custom_phrases WHERE kind=? AND deleted=0 ORDER BY builtin DESC, created_at, id',
        kind,
      );
    return rows.map(readPhrase);
  });
}

export type PresetPhraseRecord = CustomPhrase & { deleted: boolean };

export async function listPresetPhraseRecords(kind: CustomPhraseKind = 'lazy', connection?: SQLiteDatabase): Promise<PresetPhraseRecord[]> {
  const db = connection ?? await getDatabase();
  return inStoreTransaction(db, connection, async () => {
    await seedBuiltins(db, kind, kind === 'lazy' ? lazyDefaults : incidentDefaults);
    const rows = await db.getAllAsync<CustomPhraseRow>(
      'SELECT * FROM custom_phrases WHERE kind=? ORDER BY builtin DESC, created_at, id', kind,
    );
    return rows.map((row) => ({ ...readPhrase(row), deleted: Boolean(row.deleted) }));
  });
}

export async function savePresetPhrase(input: { id?: string; kind?: CustomPhraseKind; text: string }, connection?: SQLiteDatabase): Promise<void> {
  const kind = input.kind ?? 'lazy';
  const text = input.text.trim().replace(/\s+/g, ' ');
  const length = Array.from(text).length;
  if (length < 1 || length > 80) throw new Error('预设文本需为 1–80 字。');
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    await seedBuiltins(db, kind, kind === 'lazy' ? lazyDefaults : incidentDefaults);
    const rows = await db.getAllAsync<CustomPhraseRow>(
      'SELECT * FROM custom_phrases WHERE kind=?', kind,
    );
    const existing = rows.find((row) => row.id === input.id);
    if (input.id && !existing) throw new Error('预设已不存在，请刷新后重试。');
    if (existing?.builtin && !input.id?.startsWith(`builtin:${kind}:`)) throw new Error('内置预设 ID 无效。');
    if (existing && !existing.builtin && input.id?.startsWith('builtin:')) throw new Error('自定义预设 ID 无效。');
    if (rows.some((row) => row.id !== input.id && row.text.trim().replace(/\s+/g, ' ') === text)) {
      throw new Error('该分类已有相同预设。');
    }
    const phrase: CustomPhrase = {
      id: input.id ?? `preset-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`}`,
      kind, text, builtin: Boolean(existing?.builtin), createdAt: existing?.created_at ?? now(),
    };
    await db.runAsync(
      'INSERT INTO custom_phrases(id,kind,text,builtin,deleted,created_at) VALUES(?,?,?,?,0,?) '
        + 'ON CONFLICT(id) DO UPDATE SET text=excluded.text,deleted=0',
      phrase.id, phrase.kind, phrase.text, Number(phrase.builtin), phrase.createdAt,
    );
  });
}

export async function upsertCustomPhrase(phrase: CustomPhrase, connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    await db.runAsync(
      'INSERT INTO custom_phrases(id,kind,text,builtin,deleted,created_at) VALUES(?,?,?,?,0,?) '
        + 'ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,text=excluded.text,'
        + 'builtin=excluded.builtin,deleted=0',
      phrase.id, phrase.kind, phrase.text, Number(phrase.builtin ?? false), phrase.createdAt,
    );
  });
}

export async function deleteCustomPhrase(id: string, connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    await db.runAsync('UPDATE custom_phrases SET deleted=1 WHERE id=?', id);
  });
}

export async function setPresetPhraseDeleted(kind: 'incident' | 'lazy', textOrId: string, deleted = true, connection?: SQLiteDatabase): Promise<void> {
  const defaults = kind === 'incident' ? incidentDefaults : lazyDefaults;
  const legacy = kind === 'lazy' ? legacyLazyDefaults : defaults;
  const index = textOrId.startsWith(`builtin:${kind}:`)
    ? Number(textOrId.slice(`builtin:${kind}:`.length))
    : defaults.indexOf(textOrId) >= 0 ? defaults.indexOf(textOrId) : legacy.indexOf(textOrId);
  if (!Number.isInteger(index) || index < 0 || index >= defaults.length) throw new Error('内置短语不存在。');
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    await seedBuiltins(db, kind, defaults);
    await db.runAsync('UPDATE custom_phrases SET deleted=? WHERE id=? AND builtin=1', Number(deleted), `builtin:${kind}:${index}`);
  });
}

export async function restoreDefaultPhrases(kind?: 'incident' | 'lazy', connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    if (!kind || kind === 'incident') {
      await seedBuiltins(db, 'incident', incidentDefaults);
      await db.runAsync('UPDATE custom_phrases SET deleted=0 WHERE kind=? AND builtin=1', 'incident');
      for (const [index, text] of incidentDefaults.entries()) {
        await db.runAsync('UPDATE custom_phrases SET text=? WHERE id=? AND builtin=1', text, `builtin:incident:${index}`);
      }
    }
    if (!kind || kind === 'lazy') {
      await seedBuiltins(db, 'lazy', lazyDefaults);
      await db.runAsync('UPDATE custom_phrases SET deleted=0 WHERE kind=? AND builtin=1', 'lazy');
      for (const [index, text] of lazyDefaults.entries()) {
        await db.runAsync('UPDATE custom_phrases SET text=? WHERE id=? AND builtin=1', text, `builtin:lazy:${index}`);
      }
    }
  });
}

export async function listDeletedBuiltinPhrases(): Promise<{ suggest: string[]; incident: string[] }> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{ kind: CustomPhraseKind; text: string }>(
    'SELECT kind,text FROM custom_phrases WHERE builtin=1 AND deleted=1 ORDER BY kind,created_at,id',
  );
  return { suggest: rows.filter((row) => row.kind === 'lazy').map((row) => row.text),
    incident: rows.filter((row) => row.kind === 'incident').map((row) => row.text) };
}

export async function loadAppPrefsV2(): Promise<AppPrefsV2> {
  const prefs = await loadV2State(SG_V2_STORAGE_KEYS.APP_PREFS, DEFAULT_APP_PREFS_V2);
  return { ...prefs, allowLanSync: prefs.allowLanSync === true };
}

export function saveAppPrefsV2(value: AppPrefsV2, connection?: SQLiteDatabase): Promise<void> {
  return saveV2State(SG_V2_STORAGE_KEYS.APP_PREFS, { ...value, allowLanSync: value.allowLanSync === true }, connection);
}

export function loadRestRules(): Promise<RestRules> {
  return loadV2State(SG_V2_STORAGE_KEYS.REST_RULES, DEFAULT_REST_RULES);
}

export async function saveRestRules(value: RestRules, connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    await saveClientState(SG_V2_STORAGE_KEYS.REST_RULES, value, db);
    await new SqliteSyncV2Store(db).enqueueChange({ entityType: 'rest_rules', entityId: 'global',
      campusId: null, payload: { ...value, id: 'global' } }, db);
  });
}

export async function loadCampusesV2(): Promise<CampusProfileV2[]> {
  const [stored, tombstones] = await Promise.all([
    loadV2State<CampusProfileV2[] | null>(SG_V2_STORAGE_KEYS.CAMPUSES, null),
    loadCampusTombstones(),
  ]);
  const dead = new Set(tombstones);
  if (Array.isArray(stored) && stored.length > 0) {
    const filtered = stored.filter((item) => !dead.has(item.id));
    return filtered.length > 0 ? filtered : stored;
  }
  const defaults = DEFAULT_CAMPUS_PROFILES_V2.filter((item) => !dead.has(item.id));
  return cloneJson(defaults.length > 0 ? defaults : [DEFAULT_CAMPUS_PROFILES_V2[0]]);
}

export async function saveCampusesV2(value: CampusProfileV2[], connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM client_state WHERE key=?', SG_V2_STORAGE_KEYS.CAMPUSES);
    const previous = row ? JSON.parse(row.value) as CampusProfileV2[] : [];
    const oldById = new Map(previous.map((campus) => [campus.id, campus]));
    const nextById = new Map(value.map((campus) => [campus.id, campus]));
    const sync = new SqliteSyncV2Store(db);
    await saveClientState(SG_V2_STORAGE_KEYS.CAMPUSES, value, db);
    for (const campus of value) if (JSON.stringify(oldById.get(campus.id)) !== JSON.stringify(campus)) {
      await sync.enqueueChange({ entityType: 'campus_v2', entityId: campus.id, campusId: campus.id,
        payload: campus, updatedAt: campus.updatedAt }, db);
    }
    for (const campus of previous) if (!nextById.has(campus.id)) {
      await sync.enqueueChange({ entityType: 'campus_v2', entityId: campus.id, campusId: campus.id,
        payload: null, deleted: true }, db);
    }
  });
}

export function loadCampusTombstones(): Promise<string[]> {
  return loadV2State<string[]>(SG_V2_STORAGE_KEYS.CAMPUS_TOMBSTONES, []);
}

export function saveCampusTombstones(value: string[], connection?: SQLiteDatabase): Promise<void> {
  return saveV2State(SG_V2_STORAGE_KEYS.CAMPUS_TOMBSTONES, [...new Set(value)], connection);
}

export async function loadMobilityProfiles(): Promise<MobilityProfile[]> {
  const [stored, tombstones] = await Promise.all([
    loadV2State<MobilityProfile[] | null>(SG_V2_STORAGE_KEYS.MOBILITY_PROFILES, null),
    loadMobilityTombstones(),
  ]);
  const dead = new Set(tombstones);
  if (Array.isArray(stored) && stored.length > 0) {
    const filtered = stored.filter((item) => !dead.has(item.id));
    return filtered.length > 0 ? filtered : stored;
  }
  const defaults = DEFAULT_MOBILITY_PROFILES.filter((item) => !dead.has(item.id));
  return cloneJson(defaults.length > 0 ? [...defaults] : [DEFAULT_MOBILITY_PROFILES[0]]);
}

export function saveMobilityProfiles(value: MobilityProfile[], connection?: SQLiteDatabase): Promise<void> {
  return saveV2State(SG_V2_STORAGE_KEYS.MOBILITY_PROFILES, value, connection);
}

export function loadMobilityTombstones(): Promise<string[]> {
  return loadV2State<string[]>(SG_V2_STORAGE_KEYS.MOBILITY_TOMBSTONES, []);
}

export function saveMobilityTombstones(value: string[], connection?: SQLiteDatabase): Promise<void> {
  return saveV2State(SG_V2_STORAGE_KEYS.MOBILITY_TOMBSTONES, [...new Set(value)], connection);
}

export function loadScheduleUndoLog(): Promise<ScheduleUndoEntry[]> {
  return loadV2State<ScheduleUndoEntry[]>(SG_V2_STORAGE_KEYS.SCHEDULE_UNDO_LOG, []);
}

export function saveScheduleUndoLog(value: ScheduleUndoEntry[], connection?: SQLiteDatabase): Promise<void> {
  return saveV2State(SG_V2_STORAGE_KEYS.SCHEDULE_UNDO_LOG, value.slice(0, 20), connection);
}

export async function undoPlannedScheduleBatch(opId?: string, connection?: SQLiteDatabase): Promise<{
  undoneOpId: string;
  date: string;
  blocks: ScheduledBlock[];
  allBlocks: ScheduledBlock[];
  events: UnifiedEvent[];
  scheduleUndoLog: ScheduleUndoEntry[];
}> {
  const db = connection ?? await getDatabase();
  const undo = async () => {
    const logRow = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM client_state WHERE key=?', SG_V2_STORAGE_KEYS.SCHEDULE_UNDO_LOG,
    );
    const log = logRow ? JSON.parse(logRow.value) as ScheduleUndoEntry[] : [];
    const target = opId
      ? log.find((entry) => entry.opId === opId && !entry.undone)
      : log.find((entry) => !entry.undone);
    if (!target) throw new Error('没有可撤回的 AI 排程记录。');

    const currentBlocks = await listScheduledBlocks(undefined, db);
    const restoredBlocks = restoreBlocksAfterScheduleUndo(currentBlocks, target);
    const operationWithAddedIds = target as ScheduleUndoEntry & { addedBlockIds?: string[] };
    const addedBlockIds = new Set([
      ...target.afterBlocks.map((block) => block.id),
      ...(operationWithAddedIds.addedBlockIds ?? []),
    ]);
    const affectedDates = new Set([
      target.date,
      ...target.afterBlocks.map((block) => block.date),
      ...target.beforeBlocks.map((block) => block.date),
      ...currentBlocks.filter((block) => addedBlockIds.has(block.id)).map((block) => block.date),
    ]);
    for (const date of affectedDates) {
      const before = currentBlocks.filter((block) => block.date === date);
      const after = restoredBlocks.filter((block) => block.date === date);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await replaceScheduledBlocksForDate(date, after, db);
      }
    }

    const scheduleUndoLog = log.map((entry) => entry.opId === target.opId
      ? { ...entry, undone: true } : entry);
    await saveScheduleUndoLog(scheduleUndoLog, db);
    return {
      undoneOpId: target.opId,
      date: target.date,
      blocks: restoredBlocks.filter((block) => block.date === target.date),
      allBlocks: restoredBlocks,
      events: await listEvents(db),
      scheduleUndoLog,
    };
  };
  return connection ? undo() : runInTransaction(db, undo);
}

export async function applyPlannedBatch(input: {
  campusId: string;
  events: UnifiedEvent[];
  blocks: ScheduledBlock[];
  habitRules?: Array<Record<string, unknown>>;
  habitInstances?: Array<Record<string, unknown>>;
  skipInstance?: Record<string, unknown> | null;
  replaceBlockIds?: string[];
  deletePreview?: Record<string, unknown>;
  label: string;
}): Promise<{ events: UnifiedEvent[]; blocks: ScheduledBlock[]; undoEntry: ScheduleUndoEntry }> {
  const db = await getDatabase();
  const createdAt = now();
  const replaced = new Set(input.replaceBlockIds ?? []);
  const entry: ScheduleUndoEntry = {
    opId: `batch-${Date.now().toString(36)}`, date: input.blocks[0]?.date ?? createdAt.slice(0, 10),
    source: 'auto', label: input.label, beforeBlocks: [], afterBlocks: input.blocks, createdAt,
  };
  const sync = await createSyncV2StorageBridge();
  await runInTransaction(db, async () => {
    if (input.skipInstance && typeof input.skipInstance.ruleId === 'string'
      && typeof input.skipInstance.date === 'string') {
      const skippedRuleId = input.skipInstance.ruleId;
      const skippedDate = strictIsoDate(input.skipInstance.date);
      const currentBlocks = await listScheduledBlocks(skippedDate, db);
      for (const block of currentBlocks) {
        if (block.status !== 'done' && (block.ruleId === skippedRuleId
          || block.eventId === `habit:${skippedRuleId}` || block.eventId === skippedRuleId)) {
          replaced.add(block.id);
        }
      }
    }
    const deleted = (input.deletePreview as { items?: Record<string, unknown> } | undefined)?.items ?? {};
    const deletedBlocks = Array.isArray(deleted.blocks) ? deleted.blocks as Array<Record<string, unknown>> : [];
    const deletedEvents = Array.isArray(deleted.events) ? deleted.events as Array<Record<string, unknown>> : [];
    const deletedRules = Array.isArray(deleted.habit_rules) ? deleted.habit_rules as Array<Record<string, unknown>> : [];
    const deletedBlockIds = new Set(deletedBlocks
      .map(item => item.id).filter((id): id is string => typeof id === 'string'));
    const deletedEventIds = new Set(deletedEvents
      .map(item => item.id).filter((id): id is string => typeof id === 'string'));
    entry.beforeBlocks = (await listScheduledBlocks(undefined, db)).filter((block) => replaced.has(block.id)
      || deletedBlockIds.has(block.id) || deletedEventIds.has(block.eventId));
    for (const id of deletedEventIds) await deleteEvent(id, db);
    for (const id of deletedBlockIds) {
      const block = entry.beforeBlocks.find(item => item.id === id);
      if (!block || !deletedEventIds.has(block.eventId)) await deleteScheduledBlock(id, db);
    }
    for (const item of deletedRules) {
      const id = typeof item.id === 'string' ? item.id : '';
      if (!id) continue;
      const current = await sync.listEntities('habit_rule', input.campusId);
      const rule = current.find(value => value.id === id);
      if (!rule) continue;
      const pause = (input.deletePreview as { action?: string } | undefined)?.action === 'pause';
      const payload = pause ? { ...rule, status: 'paused', updatedAt: createdAt } : null;
      await sync.enqueueChange({ entityType: 'habit_rule', entityId: id, campusId: input.campusId,
        payload, deleted: !pause, updatedAt: createdAt }, db);
      if (!pause) {
        const instances = await sync.listEntities('habit_instance', input.campusId);
        for (const instance of instances.filter(value => value.ruleId === id)) {
          if (typeof instance.id !== 'string') continue;
          await sync.enqueueChange({ entityType: 'habit_instance', entityId: instance.id,
            campusId: input.campusId, payload: null, deleted: true, updatedAt: createdAt }, db);
        }
      }
    }
    for (const sourceEvent of input.events) {
      const event = { ...sourceEvent, campusId: input.campusId, updatedAt: ensureIsoTimestamp(sourceEvent.updatedAt) };
      await writeEvent(db, event);
      await sync.enqueueChange({ entityType: 'unified_event', entityId: event.id, campusId: input.campusId,
        payload: event, updatedAt: event.updatedAt }, db);
    }
    for (const sourceRule of input.habitRules ?? []) {
      const rule = { ...sourceRule, campusId: input.campusId } as Record<string, unknown>;
      const id = typeof rule.id === 'string' ? rule.id : '';
      if (!id) throw new Error('习惯规则缺少 ID。');
      await sync.enqueueChange({ entityType: 'habit_rule', entityId: id, campusId: input.campusId,
        payload: rule, updatedAt: typeof rule.updatedAt === 'string' ? rule.updatedAt : createdAt }, db);
    }
    const instances = [...(input.habitInstances ?? []), ...(input.skipInstance ? [input.skipInstance] : [])];
    for (const sourceInstance of instances) {
      const instance = { ...sourceInstance, campusId: input.campusId } as Record<string, unknown>;
      const id = typeof instance.id === 'string' ? instance.id : '';
      if (!id) throw new Error('习惯实例缺少 ID。');
      await sync.enqueueChange({ entityType: 'habit_instance', entityId: id, campusId: input.campusId,
        payload: instance, updatedAt: createdAt }, db);
    }
    for (const blockId of replaced) {
      await db.runAsync('DELETE FROM scheduled_blocks WHERE id=?', blockId);
      await sync.enqueueChange({ entityType: 'scheduled_block', entityId: blockId, campusId: input.campusId,
        payload: null, deleted: true, updatedAt: createdAt }, db);
    }
    for (const sourceBlock of input.blocks) {
      const block = { ...sourceBlock, campusId: input.campusId, updatedAt: ensureIsoTimestamp(sourceBlock.updatedAt) };
      await writeScheduledBlock(db, block, strictIsoDate(block.date));
      await sync.enqueueChange({ entityType: 'scheduled_block', entityId: block.id, campusId: input.campusId,
        payload: block, updatedAt: block.updatedAt }, db);
    }
    const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM client_state WHERE key=?', SG_V2_STORAGE_KEYS.SCHEDULE_UNDO_LOG);
    const history = row ? JSON.parse(row.value) as ScheduleUndoEntry[] : [];
    await saveScheduleUndoLog([entry, ...history], db);
  });
  return { events: input.events, blocks: input.blocks, undoEntry: entry };
}

export function loadEventsInitialized(): Promise<boolean> {
  return loadV2State<boolean>(SG_V2_STORAGE_KEYS.EVENTS_INITIALIZED, false);
}

export function saveEventsInitialized(value: boolean, connection?: SQLiteDatabase): Promise<void> {
  return saveV2State(SG_V2_STORAGE_KEYS.EVENTS_INITIALIZED, Boolean(value), connection);
}

export function loadDayOverrides(): Promise<DayOverride[]> {
  return loadV2State(SG_V2_STORAGE_KEYS.DAY_OVERRIDES, []);
}

export async function saveDayOverrides(value: DayOverride[], connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, async () => {
    const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM client_state WHERE key=?', SG_V2_STORAGE_KEYS.DAY_OVERRIDES);
    const previous = row ? JSON.parse(row.value) as DayOverride[] : [];
    const oldById = new Map(previous.map((item) => [item.id, item]));
    const nextById = new Map(value.map((item) => [item.id, item]));
    const sync = new SqliteSyncV2Store(db);
    await saveClientState(SG_V2_STORAGE_KEYS.DAY_OVERRIDES, value, db);
    for (const item of value) if (JSON.stringify(oldById.get(item.id)) !== JSON.stringify(item)) {
      await sync.enqueueChange({ entityType: 'day_override', entityId: item.id, campusId: item.campusId ?? null,
        payload: item, updatedAt: item.updatedAt }, db);
    }
    for (const item of previous) if (!nextById.has(item.id)) {
      await sync.enqueueChange({ entityType: 'day_override', entityId: item.id, campusId: item.campusId ?? null,
        payload: null, deleted: true }, db);
    }
  });
}

export function loadL3Memories(): Promise<L3AtomicMemory[]> {
  return loadV2State(SG_V2_STORAGE_KEYS.L3_MEMORIES, []);
}

export function saveL3Memories(value: L3AtomicMemory[], connection?: SQLiteDatabase): Promise<void> {
  const save = async () => {
    const db = connection ?? await getDatabase();
    const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM client_state WHERE key=?', SG_V2_STORAGE_KEYS.L3_MEMORIES);
    const previous = row ? JSON.parse(row.value) as L3AtomicMemory[] : [];
    const oldById = new Map(previous.map((memory) => [memory.id, memory]));
    const nextById = new Map(value.map((memory) => [memory.id, memory]));
    const sync = new SqliteSyncV2Store(db);
    await saveClientState(SG_V2_STORAGE_KEYS.L3_MEMORIES, value, db);
    for (const memory of value) if (JSON.stringify(oldById.get(memory.id)) !== JSON.stringify(memory)) {
      await sync.enqueueChange({ entityType: 'l3_memory', entityId: memory.id, campusId: null,
        payload: memory, updatedAt: memory.updatedAt }, db);
    }
    for (const memory of previous) if (!nextById.has(memory.id)) {
      await sync.enqueueChange({ entityType: 'l3_memory', entityId: memory.id, campusId: null,
        payload: null, deleted: true }, db);
    }
  };
  if (connection) return save();
  return getDatabase().then((db) => runInTransaction(db, async () => save()));
}

export function loadEvolutionProposals(): Promise<EvolutionProposal[]> {
  return loadV2State(SG_V2_STORAGE_KEYS.EVOLUTION_PROPOSALS, []);
}

export function saveEvolutionProposals(value: EvolutionProposal[], connection?: SQLiteDatabase): Promise<void> {
  return saveV2State(SG_V2_STORAGE_KEYS.EVOLUTION_PROPOSALS, value, connection);
}

export function loadActiveTripExecution(): Promise<ActiveTripExecution | null> {
  return loadV2State<ActiveTripExecution | null>(SG_V2_STORAGE_KEYS.ACTIVE_TRIP_EXEC, null);
}

export function saveActiveTripExecution(value: ActiveTripExecution | null): Promise<void> {
  return saveV2State(SG_V2_STORAGE_KEYS.ACTIVE_TRIP_EXEC, value);
}

export function courseCampusIdFromDraftKey(key: string): string | null {
  if (!key.startsWith('course-catalog-')) return null;
  let campusId = key.slice('course-catalog-'.length);
  if (campusId.startsWith('custom:v2-')) campusId = campusId.slice('custom:v2-'.length);
  return campusId || null;
}

async function writeEvent(db: SQLiteDatabase, event: UnifiedEvent): Promise<void> {
  const normalized = { ...event, updatedAt: ensureIsoTimestamp(event.updatedAt) };
  await db.runAsync(
    'INSERT INTO events(id,category,completed,deadline_iso,updated_at,snapshot_json) '
      + 'VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET category=excluded.category,'
      + 'completed=excluded.completed,deadline_iso=excluded.deadline_iso,'
      + 'updated_at=excluded.updated_at,snapshot_json=excluded.snapshot_json',
    normalized.id, normalized.category, Number(normalized.completed), normalized.deadlineIso,
    normalized.updatedAt, JSON.stringify(normalized),
  );
}

async function writeScheduledBlock(
  db: SQLiteDatabase,
  block: ScheduledBlock,
  date: string,
): Promise<void> {
  const normalized = { ...block, updatedAt: ensureIsoTimestamp(block.updatedAt) };
  await db.runAsync(
    'INSERT INTO scheduled_blocks(id,event_id,date,start_min,end_min,status,updated_at,snapshot_json) '
      + 'VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET event_id=excluded.event_id,'
      + 'date=excluded.date,start_min=excluded.start_min,end_min=excluded.end_min,'
      + 'status=excluded.status,updated_at=excluded.updated_at,snapshot_json=excluded.snapshot_json',
    normalized.id, normalized.eventId, date, normalized.startMin, normalized.endMin, normalized.status,
    normalized.updatedAt, JSON.stringify(normalized),
  );
}

async function seedBuiltins(
  db: SQLiteDatabase,
  kind: CustomPhraseKind,
  phrases: string[],
): Promise<void> {
  const createdAt = '1970-01-01T00:00:00.000Z';
  const legacy = kind === 'lazy' ? legacyLazyDefaults : phrases;
  for (const [index, text] of phrases.entries()) {
    const oldId = `builtin:${kind}:${index + 1}`;
    const stableId = `builtin:${kind}:${index}`;
    const legacyRow = await db.getFirstAsync<CustomPhraseRow>(
      'SELECT * FROM custom_phrases WHERE id=?', oldId,
    );
    if (legacyRow && legacyRow.text === legacy[index]) {
      const stableRow = await db.getFirstAsync<CustomPhraseRow>(
        'SELECT * FROM custom_phrases WHERE id=?', stableId,
      );
      if (stableRow) {
        await db.runAsync('UPDATE custom_phrases SET deleted=MAX(deleted,?) WHERE id=?', legacyRow.deleted, stableId);
        await db.runAsync('DELETE FROM custom_phrases WHERE id=?', oldId);
      } else {
        await db.runAsync('UPDATE custom_phrases SET id=?,text=? WHERE id=?', stableId, text, oldId);
      }
    }
    await db.runAsync(
      'INSERT OR IGNORE INTO custom_phrases(id,kind,text,builtin,deleted,created_at) '
        + 'VALUES(?,?,?,1,0,?)',
      stableId, kind, text, createdAt,
    );
  }
}

type CustomPhraseRow = {
  id: string;
  kind: CustomPhraseKind;
  text: string;
  builtin: number;
  deleted: number;
  created_at: string;
};

function readPhrase(row: CustomPhraseRow): CustomPhrase {
  return {
    id: row.id,
    kind: row.kind,
    text: row.text,
    builtin: Boolean(row.builtin),
    createdAt: row.created_at,
  };
}

async function loadV2State<T>(key: string, fallback: T): Promise<T> {
  const db = await getDatabase();
  return runInTransaction(db, async () => {
    const stored = await loadClientState<T>(key);
    return stored === null ? cloneJson(fallback) : stored;
  });
}

async function saveV2State<T>(key: string, value: T, connection?: SQLiteDatabase): Promise<void> {
  const db = connection ?? await getDatabase();
  await inStoreTransaction(db, connection, () => saveClientState(key, value, db));
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function strictIsoDate(value: string): string {
  const normalized = normalizeIsoDate(value, '');
  if (!normalized || normalized !== value) throw new Error('日期必须是有效的 YYYY-MM-DD。');
  return normalized;
}
