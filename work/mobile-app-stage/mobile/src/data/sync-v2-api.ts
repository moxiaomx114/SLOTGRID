import type { SyncCredentials } from './sync-engine.ts';
import {
  confirmAgentDispatchV2,
  dispatchAgentV2,
  fetchHealthCapabilities,
  listConflictsV2,
  listHabitInstancesV2,
  listHabitRulesV2,
  pullSyncV2,
  pushSyncV2 as pushSyncV2Raw,
  resolveConflictV2,
  rollHabitInstancesV2,
  setHabitInstanceStatusV2,
  undoPlanBatchV2,
  v2Request,
  type SyncV2Fetch,
  type SyncV2PushRequest,
} from './sync-client.ts';

export type SyncV2ConflictStrategy = 'lww' | 'manual';

export type SyncV2WaitResponse = {
  changed: boolean;
  cursor: number;
};

export type SyncV2HistoryItem = {
  historyId: string;
  seq: number;
  entityType: string;
  entityId: string;
  campusId: string | null;
  actorDeviceId: string | null;
  action: string;
  prevRevision: number;
  newRevision: number;
  summary: string;
  createdAt: string;
  revertsHistoryId: string | null;
  canRollback: boolean;
};

export type SyncV2HistoryResponse = {
  items: SyncV2HistoryItem[];
};

export type SyncV2RollbackResponse = {
  status: string;
  entityType: string;
  entityId: string;
  revision: number;
  historyId: string;
  cursor: number;
};

export {
  confirmAgentDispatchV2,
  dispatchAgentV2,
  fetchHealthCapabilities,
  listConflictsV2,
  listHabitInstancesV2,
  listHabitRulesV2,
  pullSyncV2,
  resolveConflictV2,
  rollHabitInstancesV2,
  setHabitInstanceStatusV2,
  undoPlanBatchV2,
};
export type { SyncV2Fetch, SyncV2PushRequest };

export async function pushSyncV2(
  credentials: SyncCredentials,
  body: SyncV2PushRequest,
  options: { fetchImpl?: SyncV2Fetch; signal?: AbortSignal } = {},
) {
  return pushSyncV2Raw(credentials, {
    conflictStrategy: body.conflictStrategy ?? 'lww',
    ...body,
  }, options);
}

export async function waitSyncV2(
  credentials: SyncCredentials,
  cursor: number,
  timeoutSec = 25,
  options: { fetchImpl?: SyncV2Fetch; signal?: AbortSignal } = {},
): Promise<SyncV2WaitResponse> {
  const safeCursor = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
  const clampedTimeoutSec = Number.isFinite(timeoutSec)
    ? Math.max(1, Math.min(30, Math.trunc(timeoutSec)))
    : 25;
  // Ensure native pinned TLS readTimeout exceeds server long-poll wait by >= 5s (bounded by native 60s max).
  const timeoutMs = Math.min(60_000, (clampedTimeoutSec + 5) * 1000);
  const query = new URLSearchParams({
    cursor: String(safeCursor),
    timeout: String(clampedTimeoutSec),
  });
  return v2Request<SyncV2WaitResponse>(
    credentials,
    `/api/v2/sync/wait?${query.toString()}`,
    'GET',
    undefined,
    options.fetchImpl,
    options.signal,
    timeoutMs,
  );
}

export async function listHistoryV2(
  credentials: SyncCredentials,
  params: {
    limit?: number;
    entityType?: string;
    entityId?: string;
    fetchImpl?: SyncV2Fetch;
    signal?: AbortSignal;
  } = {},
): Promise<SyncV2HistoryResponse> {
  const query = new URLSearchParams();
  const limit = typeof params.limit === 'number' && Number.isFinite(params.limit)
    ? Math.max(1, Math.min(100, Math.trunc(params.limit)))
    : 20;
  query.set('limit', String(limit));
  if (params.entityType) query.set('entityType', params.entityType);
  if (params.entityId) query.set('entityId', params.entityId);
  return v2Request<SyncV2HistoryResponse>(
    credentials,
    `/api/v2/history?${query.toString()}`,
    'GET',
    undefined,
    params.fetchImpl,
    params.signal,
  );
}

export async function rollbackHistoryV2(
  credentials: SyncCredentials,
  historyId: string,
  options: { fetchImpl?: SyncV2Fetch; signal?: AbortSignal } = {},
): Promise<SyncV2RollbackResponse> {
  const normalized = historyId.trim();
  if (!normalized) throw new Error('历史记录编号不能为空。');
  return v2Request<SyncV2RollbackResponse>(
    credentials,
    `/api/v2/history/${encodeURIComponent(normalized)}/rollback`,
    'POST',
    {},
    options.fetchImpl,
    options.signal,
  );
}

export function createSyncV2Api(credentials: SyncCredentials, fetchImpl?: SyncV2Fetch) {
  return {
    fetchHealthCapabilities: () => fetchHealthCapabilities(credentials, fetchImpl),
    pullSyncV2: (options?: { cursor?: number; limit?: number }) => pullSyncV2(credentials, { ...options, fetchImpl }),
    pushSyncV2: (body: SyncV2PushRequest) => pushSyncV2(credentials, body, { fetchImpl }),
    waitSyncV2: (cursor: number, timeoutSec = 25, signal?: AbortSignal) =>
      waitSyncV2(credentials, cursor, timeoutSec, { fetchImpl, signal }),
    listHistoryV2: (params?: { limit?: number; entityType?: string; entityId?: string; signal?: AbortSignal }) =>
      listHistoryV2(credentials, { ...params, fetchImpl }),
    rollbackHistoryV2: (historyId: string, signal?: AbortSignal) =>
      rollbackHistoryV2(credentials, historyId, { fetchImpl, signal }),
    listConflictsV2: () => listConflictsV2(credentials, fetchImpl),
    resolveConflictV2: (
      id: string,
      body: { expectedRevision: number; choice: 'keep_current' | 'apply_incoming' | 'use_merged'; mergedPayload?: unknown },
    ) => resolveConflictV2(credentials, id, body, { fetchImpl }),
    dispatchAgentV2: (body: Parameters<typeof dispatchAgentV2>[1]) => dispatchAgentV2(credentials, body, fetchImpl),
    confirmAgentDispatchV2: (runId: string) => confirmAgentDispatchV2(credentials, runId, fetchImpl),
    undoPlanBatchV2: (batchId: string) => undoPlanBatchV2(credentials, batchId, fetchImpl),
    listHabitRulesV2: (campusId: string) => listHabitRulesV2(credentials, campusId, fetchImpl),
    rollHabitInstancesV2: (body: Parameters<typeof rollHabitInstancesV2>[1]) =>
      rollHabitInstancesV2(credentials, body, fetchImpl),
    listHabitInstancesV2: (ruleId: string, date: string) => listHabitInstancesV2(credentials, ruleId, date, fetchImpl),
    setHabitInstanceStatusV2: (ruleId: string, date: string, status: 'done' | 'skipped') =>
      setHabitInstanceStatusV2(credentials, ruleId, date, status, fetchImpl),
  };
}
