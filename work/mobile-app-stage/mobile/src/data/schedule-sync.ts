export type CourseSchedule = {
  entity_id: string;
  snapshot: Record<string, unknown>;
};

export function scheduleToPersist(
  schedules: CourseSchedule[],
  edited: Record<string, unknown>,
): CourseSchedule {
  const current = schedules.find((schedule) => !schedule.entity_id.startsWith('mobile-'))
    ?? schedules[0];
  return {
    entity_id: current?.entity_id ?? 'mobile-weekly-course',
    snapshot: { ...(current?.snapshot ?? {}), ...edited },
  };
}
