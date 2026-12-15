import { audit, plan } from './planner.ts';
import type { CampusSnapshot } from './types.ts';

export type TripReview = {
  requiresConfirmation: true;
  snapshot: CampusSnapshot;
  plan: ReturnType<typeof plan>;
  auditIssues: string[];
};

export type PersistedTripReview = {
  review: TripReview;
  snapshot: Record<string, unknown>;
};

export function hasPendingTripRouteReview(
  pending: { snapshot: Record<string, unknown> | null; deleted: boolean } | null,
): boolean {
  return Boolean(pending?.snapshot && !pending.deleted);
}

export function canStartNewTripRoute(hasPendingReview: boolean): boolean {
  return !hasPendingReview;
}

export function replanConflictedTrip(snapshot: CampusSnapshot): TripReview {
  const candidate = plan(snapshot);
  const auditIssues = candidate.status === 'ok' ? audit(snapshot, candidate) : [candidate.reason];
  return {
    requiresConfirmation: true,
    snapshot,
    plan: candidate,
    auditIssues,
  };
}

export function replanPersistedTrip(
  persistedSnapshot: Record<string, unknown>,
  now: number,
): PersistedTripReview {
  if (typeof persistedSnapshot.start !== 'string'
      || typeof persistedSnapshot.goal !== 'string'
      || !Number.isInteger(persistedSnapshot.deadline)
      || !Array.isArray(persistedSnapshot.edges)
      || !Array.isArray(persistedSnapshot.all_tasks)
      || !Array.isArray(persistedSnapshot.done)) {
    throw new Error('行程数据不完整，无法重新规划。');
  }

  const tasks = persistedSnapshot.all_tasks.filter(isCampusTask);
  if (tasks.length !== persistedSnapshot.all_tasks.length) {
    throw new Error('行程待办资料不完整，无法重新规划。');
  }
  const done = persistedSnapshot.done.filter((item): item is string => typeof item === 'string');
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const currentPlace = [...done].reverse()
    .map((taskId) => taskById.get(taskId)?.place)
    .find((place): place is string => typeof place === 'string')
    ?? persistedSnapshot.start;
  const routeSnapshot: CampusSnapshot = {
    start: currentPlace,
    goal: persistedSnapshot.goal,
    now,
    deadline: Number(persistedSnapshot.deadline),
    class_time: typeof persistedSnapshot.class_time === 'number'
      ? persistedSnapshot.class_time
      : Number(persistedSnapshot.deadline),
    buffer: typeof persistedSnapshot.buffer === 'number' ? persistedSnapshot.buffer : 0,
    edges: persistedSnapshot.edges as CampusSnapshot['edges'],
    tasks: tasks.filter((task) => !done.includes(task.id)),
  };
  const review = replanConflictedTrip(routeSnapshot);
  const previousRevision = Number.isInteger(persistedSnapshot.revision)
    ? Number(persistedSnapshot.revision)
    : 0;

  return {
    review,
    snapshot: {
      ...persistedSnapshot,
      start: routeSnapshot.start,
      now,
      revision: previousRevision + 1,
    },
  };
}

function isCampusTask(value: unknown): value is CampusSnapshot['tasks'][number] {
  if (!value || typeof value !== 'object') return false;
  const task = value as Record<string, unknown>;
  return typeof task.id === 'string'
    && typeof task.label === 'string'
    && typeof task.place === 'string'
    && Number.isInteger(task.service)
    && Number.isInteger(task.opens)
    && Number.isInteger(task.closes)
    && Number.isInteger(task.queue)
    && Number.isInteger(task.priority)
    && typeof task.required === 'boolean';
}
