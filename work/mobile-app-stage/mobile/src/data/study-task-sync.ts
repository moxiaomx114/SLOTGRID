import type { CampusTask } from '@/src/domain/types';

export type StudyTaskEntity = {
  entityId: string;
  snapshot: { id: string; label: string; place: string; service: number };
};

export function studyTaskToEntity(task: CampusTask): StudyTaskEntity | null {
  if (!task.id.startsWith('study_')) return null;
  return {
    entityId: task.id,
    snapshot: {
      id: task.id,
      label: task.label,
      place: task.place,
      service: task.service,
    },
  };
}

export function createStudyTaskId(uuid: string): string {
  return `study_${uuid.replaceAll('-', '')}`;
}

export function mergeStudyTasks(
  localTasks: CampusTask[],
  syncedTasks: CampusTask[],
): CampusTask[] {
  const localById = new Map(localTasks.map((task) => [task.id, task]));
  const syncedIds = new Set(syncedTasks.map((task) => task.id));
  const retainedTasks = localTasks.filter((task) => !syncedIds.has(task.id));
  const mergedTasks = syncedTasks.map((syncedTask) => {
    const localTask = localById.get(syncedTask.id);
    if (!localTask) return syncedTask;
    return {
      ...localTask,
      ...syncedTask,
      queue: localTask.queue,
      opens: localTask.opens,
      closes: localTask.closes,
      priority: localTask.priority,
      required: localTask.required,
      kind: localTask.kind ?? syncedTask.kind,
    };
  });
  return [...retainedTasks, ...mergedTasks];
}
