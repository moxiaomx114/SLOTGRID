import type { SyncEntity } from './repository';

export type BootstrapDecision =
  | { kind: 'apply'; entity: SyncEntity }
  | { kind: 'conflict'; local: SyncEntity; remote: SyncEntity | null; queued: boolean };

export function planBootstrapMerge(
  localEntities: SyncEntity[],
  remoteEntities: SyncEntity[],
  queuedEntityKeys: Set<string>,
): BootstrapDecision[] {
  const localByKey = new Map(localEntities.map((entity) => [entityKey(entity), entity]));
  const remoteKeys = new Set(remoteEntities.map(entityKey));
  const decisions: BootstrapDecision[] = [];

  for (const remote of remoteEntities) {
    const key = entityKey(remote);
    const local = localByKey.get(key);
    const queued = queuedEntityKeys.has(key);
    if (!local || (!queued && sameEntity(local, remote))) {
      decisions.push({ kind: 'apply', entity: remote });
    } else {
      decisions.push({ kind: 'conflict', local, remote, queued });
    }
  }

  for (const local of localEntities) {
    const key = entityKey(local);
    if (!remoteKeys.has(key)) {
      decisions.push({
        kind: 'conflict', local, remote: null,
        queued: queuedEntityKeys.has(key),
      });
    }
  }
  return decisions;
}

function sameEntity(left: SyncEntity, right: SyncEntity): boolean {
  return left.deleted === right.deleted
    && JSON.stringify(left.snapshot) === JSON.stringify(right.snapshot);
}

function entityKey(entity: Pick<SyncEntity, 'entity_type' | 'entity_id'>): string {
  return `${entity.entity_type}:${entity.entity_id}`;
}
