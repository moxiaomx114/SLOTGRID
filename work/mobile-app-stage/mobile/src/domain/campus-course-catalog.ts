import type { ScheduleCourse } from './schedule-intelligence.ts';

export const courseCatalogDraftKey = (campusId: string) => 'course-catalog-custom:v2-' + campusId;

type LoadCatalog = (key: string) => Promise<ScheduleCourse[] | null | undefined>;

export async function loadCourseCatalogs(campusIds: string[], load: LoadCatalog) {
  const entries = await Promise.all(campusIds.map(async (id) => [
    id, await load(courseCatalogDraftKey(id)) ?? [],
  ] as const));
  return Object.fromEntries(entries);
}

export type CatalogWriteOptions = {
  mode?: 'merge' | 'replace';
  requireEmpty?: boolean;
  isCurrent?: () => boolean;
};

export async function persistCampusCourseCatalog(
  targetCampusId: string,
  courses: ScheduleCourse[],
  options: CatalogWriteOptions | undefined,
  storage: {
    load: LoadCatalog;
    save: (key: string, courses: ScheduleCourse[]) => Promise<void>;
    getActiveCampusId: () => string;
    publish: (courses: ScheduleCourse[]) => Promise<void>;
  },
) {
  const key = courseCatalogDraftKey(targetCampusId);
  const current = options?.mode === 'merge' || options?.requireEmpty ? await storage.load(key) ?? [] : [];
  if (options?.requireEmpty && current.length) throw new Error('课表已更新，请重新导入并确认。');
  const next = options?.mode === 'merge' ? mergeCourseCatalog(current, courses) : courses;
  if (options?.isCurrent && !options.isCurrent()) throw new Error('课表导入请求已失效。');
  await storage.save(key, next);
  if (targetCampusId === storage.getActiveCampusId()) await storage.publish(next);
  return next;
}

export function ensureStableCourseIds(courses: readonly ScheduleCourse[]): ScheduleCourse[] {
  return courses.map((course) => {
    if (typeof course.courseId === 'string' && course.courseId.trim()) return course;
    const identity = JSON.stringify({
      title: course.title.trim(),
      weekdays: [...course.weekdays].sort((left, right) => left - right),
      validFrom: course.valid_from,
      validTo: course.valid_to,
      start: course.time,
      end: course.end_time,
      place: course.place.trim(),
      room: course.room?.trim() ?? '',
      code: course.id ?? '',
      weeks: course.weeks_text ?? '',
    });
    return { ...course, courseId: `course-${stableHash(identity)}` };
  });
}

function stableHash(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

export function restoreCourseCatalogs(campusIds: string[], activeId: string,
  all?: Record<string, ScheduleCourse[]>, legacy?: ScheduleCourse[]) {
  return Object.fromEntries(campusIds.map((id) => [id,
    all ? (Object.hasOwn(all, id) ? all[id] : []) : id === activeId ? legacy ?? [] : [],
  ]));
}

export function mergeCourseCatalog(current: ScheduleCourse[], imported: ScheduleCourse[]) {
  const occurrence = (course: ScheduleCourse, day: number) => JSON.stringify([
    course.title.trim(), day, course.time, course.end_time, course.valid_from, course.valid_to,
  ]);
  const existing = new Set(current.flatMap((course) => course.weekdays.map((day) => occurrence(course, day))));
  const result = [...current];
  for (const course of imported) {
    const weekdays = course.weekdays.filter((day) => {
      const key = occurrence(course, day);
      if (existing.has(key)) return false;
      existing.add(key);
      return true;
    });
    if (weekdays.length) result.push({ ...course, weekdays });
  }
  return result;
}
