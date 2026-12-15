import type { UnifiedEvent } from './contracts.ts';

export type TodayHabitStatus = 'planned' | 'done' | 'skipped';
export type TodayHabitEntry = {
  id: string;
  ruleId: string;
  date: string;
  campusId: string | null;
  title: string;
  durationMin: number;
  status: TodayHabitStatus;
  source: 'desktop_rule' | 'mobile_rule' | 'local_event';
  frequency?: string;
  timePreference?: string;
};

type HabitRule = Record<string, unknown> & {
  id: string;
  title: string;
  durationMin: number;
  campusId?: string | null;
};
type HabitInstance = Record<string, unknown> & {
  id: string;
  ruleId: string;
  date: string;
  status: TodayHabitStatus;
};

export function buildTodayHabitEntries(
  events: readonly UnifiedEvent[],
  rules: readonly Record<string, unknown>[],
  instances: readonly Record<string, unknown>[],
  date: string,
  campusId: string,
): TodayHabitEntry[] {
  const validRules = rules.filter((value): value is HabitRule => isRecord(value)
    && typeof value.id === 'string' && typeof value.title === 'string'
    && typeof value.durationMin === 'number' && Number.isFinite(value.durationMin)
    && value.status !== 'paused' && (!value.campusId || value.campusId === campusId))
    .filter((rule) => isRuleScheduled(rule, date));
  const validInstances = instances.filter((value): value is HabitInstance => isRecord(value)
    && typeof value.id === 'string' && typeof value.ruleId === 'string' && value.date === date
    && ['planned', 'done', 'skipped'].includes(String(value.status)));
  const instanceByRule = new Map(validInstances.map((instance) => [instance.ruleId, instance]));
  const entries = validRules.map((rule): TodayHabitEntry => {
    const instance = instanceByRule.get(rule.id);
    return {
      id: instance?.id ?? todayHabitInstanceId(rule.id, date), ruleId: rule.id, date,
      campusId: typeof rule.campusId === 'string' ? rule.campusId : campusId,
      title: rule.title, durationMin: rule.durationMin,
      frequency: typeof rule.frequency === 'string' ? rule.frequency : 'daily',
      timePreference: typeof rule.timePreference === 'string' ? rule.timePreference : 'any',
      status: instance?.status ?? 'planned',
      source: rule.source === 'mobile' ? 'mobile_rule' : 'desktop_rule',
    };
  });
  const ruleIds = new Set(validRules.map((rule) => rule.id));
  const managedHabitEventIds = new Set(rules.flatMap((value) => typeof value.id === 'string' ? [value.id] : []));
  for (const event of events) {
    if ((event.category !== 'habit' && event.category !== 'cycle') || ruleIds.has(event.id)
      || managedHabitEventIds.has(event.id) || event.sourceRef?.startsWith('habit-rule:')
      || event.id.startsWith('habit:')
      || (event.campusId && event.campusId !== campusId)) continue;
    const instance = instanceByRule.get(event.id);
    entries.push({
      id: instance?.id ?? todayHabitInstanceId(event.id, date), ruleId: event.id, date,
      campusId: event.campusId ?? campusId, title: event.title, durationMin: event.durationMin,
      status: instance?.status ?? (event.lastCompletedDate === date ? 'done' : 'planned'),
      source: 'local_event',
    });
  }
  return entries.sort((left, right) => left.title.localeCompare(right.title, 'zh-CN'));
}

export function todayHabitInstanceId(ruleId: string, date: string): string {
  let hash = 2166136261;
  for (const char of `${ruleId}|${date}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return `habit-${(hash >>> 0).toString(16)}-${date}`;
}

function isRuleScheduled(rule: HabitRule, date: string): boolean {
  if (typeof rule.startDate === 'string' && date < rule.startDate) return false;
  if (typeof rule.endDate === 'string' && date > rule.endDate) return false;
  if (Array.isArray(rule.exceptions) && rule.exceptions.includes(date)) return false;
  const weekdays = Array.isArray(rule.weekdays) ? rule.weekdays : [];
  const weekday = new Date(`${date}T12:00:00`).getDay() || 7;
  return weekdays.includes(weekday);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
