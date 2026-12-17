import type {
  SyncV2AuthorizationState,
  SyncV2DeviceAppliedRevision,
  SyncV2Envelope,
  SyncV2ProposalReceipt,
} from '../domain/contracts.ts';
import { SyncHttpError } from './sync-engine.ts';

export type SyncV2Api = {
  fetchHealthCapabilities(): Promise<Record<string, unknown>>;
  pullSyncV2(options?: { cursor?: number; limit?: number }): Promise<Record<string, unknown>>;
  pushSyncV2(body: {
    schemaVersion: 2;
    conflictStrategy?: 'lww' | 'manual';
    changes: SyncV2Envelope[];
    ackCursor: number;
    deviceAppliedRevision: SyncV2DeviceAppliedRevision[];
    proposalReceipts: SyncV2ProposalReceipt[];
    authorization?: { expectedRevision: number; allowL2Samples: boolean; allowL3Memory: boolean };
  }): Promise<Record<string, unknown>>;
  listConflictsV2?(): Promise<{ items: Array<Record<string, unknown>> }>;
  resolveConflictV2(
    conflictId: string,
    body: { expectedRevision: number; choice: 'keep_current' | 'apply_incoming' | 'use_merged'; mergedPayload?: unknown },
  ): Promise<Record<string, unknown>>;
};

export type SyncV2StorePort = {
  isBootstrapped(): Promise<boolean>;
  migrateLocalBusinessData?(): Promise<number>;
  getCursor(): Promise<number>;
  getAuthorization(): Promise<SyncV2AuthorizationState>;
  saveAuthorization(value: SyncV2AuthorizationState): Promise<void>;
  applySnapshot(entities: SyncV2Envelope[], cursor: number): Promise<void>;
  beginSending(authorization: SyncV2AuthorizationState): Promise<SyncV2Envelope[]>;
  restorePending(changeId: string): Promise<void>;
  acknowledgeChange(changeId: string, revision: number): Promise<void>;
  savePushConflict(envelope: SyncV2Envelope, receipt: Record<string, unknown>): Promise<void>;
  applyRemotePage(
    changes: Array<{ cursor: number; actorDeviceId: string; envelope: SyncV2Envelope }>,
    nextCursor: number,
    deviceId: string,
  ): Promise<void>;
  getDeviceAppliedRevisions(): Promise<SyncV2DeviceAppliedRevision[]>;
  listProposalReceipts(): Promise<SyncV2ProposalReceipt[]>;
  saveConflictEntity(envelope: SyncV2Envelope): Promise<void>;
  saveProposalReceipt?(deviceId: string, receipt: SyncV2ProposalReceipt): Promise<void>;
  saveServerConflicts?(items: Array<Record<string, unknown>>): Promise<void>;
  clearConflict?(conflictId: string): Promise<void>;
};

export type SyncV2Summary = {
  pushed: number;
  pulled: number;
  conflicts: number;
  cursor: number;
  authorizationRevision: number;
};

export async function synchronizeV2(
  store: SyncV2StorePort,
  api: SyncV2Api,
  credentials: { deviceId: string },
  options: {
    authorization?: { expectedRevision: number; allowL2Samples: boolean; allowL3Memory: boolean };
  } = {},
): Promise<SyncV2Summary> {
  const health = await api.fetchHealthCapabilities();
  const capabilities = health.capabilities && typeof health.capabilities === 'object'
    ? health.capabilities as Record<string, unknown> : {};
  if (health.protocolVersion !== 2 || capabilities.syncV2 !== true) {
    throw new Error('电脑端不支持 V2 同步协议。');
  }
  await store.migrateLocalBusinessData?.();

  let authorization = await store.getAuthorization();
  let cursor = await store.getCursor();
  let pulled = 0;
  if (!await store.isBootstrapped()) {
    const snapshot = await api.pullSyncV2();
    await applySnapshot(store, snapshot);
    authorization = authorizationFrom(snapshot, authorization);
    cursor = numeric(snapshot.cursor, 0);
    await store.saveAuthorization(authorization);
  } else {
    const preflight = await api.pullSyncV2({ cursor, limit: 200 });
    const serverAuthorization = authorizationFrom(preflight, authorization);
    if (serverAuthorization.authorizationRevision !== authorization.authorizationRevision) {
      const snapshot = await api.pullSyncV2();
      await applySnapshot(store, snapshot);
      authorization = authorizationFrom(snapshot, serverAuthorization);
      cursor = numeric(snapshot.cursor, cursor);
      await store.saveAuthorization(authorization);
    } else {
      const page = deltaFrom(preflight, cursor);
      await store.applyRemotePage(page.changes, page.nextCursor, credentials.deviceId);
      pulled += page.changes.length;
      cursor = page.nextCursor;
    }
  }

  if (options.authorization) {
    authorization = {
      authorizationRevision: options.authorization.expectedRevision,
      allowL2Samples: options.authorization.allowL2Samples,
      allowL3Memory: options.authorization.allowL3Memory,
    };
  }

  const queued = await store.beginSending(authorization);
  const eligible = queued.filter((envelope) => envelope.entityType !== 'policy_version'
    && (envelope.entityType !== 'episodic_sample' || authorization.allowL2Samples)
    && (envelope.entityType !== 'l3_memory' || authorization.allowL3Memory));
  if (options.authorization && eligible.length === 0) {
    const response = await api.pushSyncV2({
      schemaVersion: 2, conflictStrategy: 'lww', changes: [], ackCursor: cursor,
      deviceAppliedRevision: await store.getDeviceAppliedRevisions(),
      proposalReceipts: await store.listProposalReceipts(),
      authorization: options.authorization,
    });
    authorization = authorizationFrom(response, authorization);
    await store.saveAuthorization(authorization);
    await consumeProposalReceipts(store, credentials.deviceId, response);
  }
  let pushed = 0;
  let conflicts = 0;
  const deviceAppliedRevision = await store.getDeviceAppliedRevisions();
  const proposalReceipts = await store.listProposalReceipts();
  for (let start = 0; start < eligible.length; start += 100) {
    const batch = eligible.slice(start, start + 100);
    const response = await api.pushSyncV2({
      schemaVersion: 2,
      conflictStrategy: 'lww',
      changes: batch,
      ackCursor: cursor,
      deviceAppliedRevision,
      proposalReceipts,
      ...(options.authorization ? { authorization: options.authorization } : {}),
    });
    await consumeProposalReceipts(store, credentials.deviceId, response);
    const receipts = Array.isArray(response.receipts) ? response.receipts as Array<Record<string, unknown>> : [];
    const receiptsByChange = new Map(receipts.map((receipt) => [String(receipt.clientMutationId ?? receipt.changeId ?? ''), receipt]));
    for (const envelope of batch) {
      const receipt = receiptsByChange.get(envelope.changeId);
      if (!receipt) {
        await store.restorePending(envelope.changeId);
        throw new Error('电脑端返回了无法识别的 V2 同步回执。');
      }
      if ((receipt.status === 'applied' || receipt.status === 'duplicate') && Number.isInteger(receipt.revision)) {
        await store.acknowledgeChange(envelope.changeId, Number(receipt.revision));
        pushed += 1;
      } else if (receipt.status === 'conflict') {
        await store.savePushConflict(envelope, receipt);
        conflicts += 1;
      } else if (receipt.status === 'rejected') {
        await store.restorePending(envelope.changeId);
        const reason = typeof receipt.reason === 'string' ? receipt.reason
          : typeof receipt.message === 'string' ? receipt.message : '电脑端拒绝了这条 V2 同步变更。';
        throw new Error(reason);
      } else {
        await store.restorePending(envelope.changeId);
        throw new Error('电脑端返回了无法识别的 V2 同步状态。');
      }
    }
    if (conflicts > 0 && api.listConflictsV2 && store.saveServerConflicts) {
      const latestConflicts = await api.listConflictsV2();
      await store.saveServerConflicts(latestConflicts.items ?? []);
    }
    if (response.authorization && typeof response.authorization === 'object') {
      const updatedAuthorization = authorizationFrom(response, authorization);
      if (updatedAuthorization.authorizationRevision !== authorization.authorizationRevision) {
        authorization = updatedAuthorization;
        await store.saveAuthorization(authorization);
      }
    }
  }

  const latest = await api.pullSyncV2({ cursor, limit: 200 });
  const latestAuthorization = authorizationFrom(latest, authorization);
  if (latestAuthorization.authorizationRevision !== authorization.authorizationRevision) {
    const snapshot = await api.pullSyncV2();
    await applySnapshot(store, snapshot);
    authorization = authorizationFrom(snapshot, latestAuthorization);
    cursor = numeric(snapshot.cursor, cursor);
    await store.saveAuthorization(authorization);
  } else {
    let page = deltaFrom(latest, cursor);
    while (true) {
      await store.applyRemotePage(page.changes, page.nextCursor, credentials.deviceId);
      pulled += page.changes.length;
      cursor = page.nextCursor;
      if (!page.hasMore) break;
      page = deltaFrom(await api.pullSyncV2({ cursor, limit: 200 }), cursor);
    }
  }

  return {
    pushed, pulled, conflicts, cursor,
    authorizationRevision: authorization.authorizationRevision,
  };
}

export async function resolveSyncV2Conflict(
  store: SyncV2StorePort,
  api: SyncV2Api,
  conflictId: string,
  body: { expectedRevision: number; choice: 'keep_current' | 'apply_incoming' | 'use_merged'; mergedPayload?: unknown },
): Promise<Record<string, unknown>> {
  try {
    const result = await api.resolveConflictV2(conflictId, body);
    await store.clearConflict?.(conflictId);
    return result;
  } catch (error) {
    if (!(error instanceof SyncHttpError) || error.status !== 409) throw error;
    const details = error.details && typeof error.details === 'object'
      ? error.details as Record<string, unknown> : {};
    let currentEntity = details.currentEntity as SyncV2Envelope | null | undefined;
    if (currentEntity && typeof currentEntity === 'object') {
      await store.saveConflictEntity(currentEntity);
    } else {
      const snapshot = await api.pullSyncV2();
      await applySnapshot(store, snapshot);
      const entities = Array.isArray(snapshot.entities) ? snapshot.entities as SyncV2Envelope[] : [];
      currentEntity = entities.find((entity) => entity.entityType === details.entityType
        && entity.entityId === details.entityId);
    }
    return { status: 'conflict', conflictId, currentEntity: currentEntity ?? null, requiresReselection: true };
  }
}

async function consumeProposalReceipts(
  store: SyncV2StorePort, deviceId: string, response: Record<string, unknown>,
): Promise<void> {
  if (!store.saveProposalReceipt || !Array.isArray(response.proposalReceipts)) return;
  for (const item of response.proposalReceipts) {
    if (!item || typeof item !== 'object') continue;
    const receipt = item as Record<string, unknown>;
    if (typeof receipt.runId !== 'string' || typeof receipt.proposalId !== 'string'
        || !['pending', 'accepted', 'rejected', 'applied', 'superseded'].includes(String(receipt.status))) continue;
    await store.saveProposalReceipt(deviceId, receipt as unknown as SyncV2ProposalReceipt);
  }
}

function authorizationFrom(value: Record<string, unknown>, fallback: SyncV2AuthorizationState): SyncV2AuthorizationState {
  const raw = value.authorization && typeof value.authorization === 'object'
    ? value.authorization as Record<string, unknown> : value;
  return {
    authorizationRevision: numeric(raw.authorizationRevision, fallback.authorizationRevision),
    allowL2Samples: typeof raw.allowL2Samples === 'boolean' ? raw.allowL2Samples : fallback.allowL2Samples,
    allowL3Memory: typeof raw.allowL3Memory === 'boolean' ? raw.allowL3Memory : fallback.allowL3Memory,
  };
}

function numeric(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function deltaFrom(value: Record<string, unknown>, cursor: number) {
  if (value.mode !== 'delta' || !Array.isArray(value.changes)) {
    throw new Error('电脑端返回了无法识别的 V2 增量页。');
  }
  return {
    changes: value.changes as Array<{ cursor: number; actorDeviceId: string; envelope: SyncV2Envelope }>,
    nextCursor: numeric(value.nextCursor, cursor),
    hasMore: value.hasMore === true,
  };
}

async function applySnapshot(store: SyncV2StorePort, snapshot: Record<string, unknown>): Promise<void> {
  if (snapshot.mode !== 'snapshot' || !Array.isArray(snapshot.entities)) {
    throw new Error('电脑端返回了无法识别的 V2 快照。');
  }
  await store.applySnapshot(snapshot.entities as SyncV2Envelope[], numeric(snapshot.cursor, 0));
}
