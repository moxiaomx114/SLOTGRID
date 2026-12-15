import type { RestRules, ScheduledBlock, UnifiedEvent } from './contracts.ts';
import { auditPlannerBlocks, autoScheduleEventsAntiBurnout, type PlannerGap } from './planner-v2.ts';
import { todayHabitInstanceId } from './today-habits.ts';

export type HabitScheduleExpansion = {
  events: UnifiedEvent[];
  blocks: ScheduledBlock[];
  instances: Array<Record<string, unknown>>;
};

export function expandHabitRulesForWeek(input: {
  rules: Array<Record<string, unknown>>;
  events: readonly UnifiedEvent[];
  blocks: readonly ScheduledBlock[];
  gaps: readonly PlannerGap[];
  instances: readonly Record<string, unknown>[];
  startDate: string;
  campusId: string;
  restRules: RestRules;
  days?: number;
}): HabitScheduleExpansion {
  const result: HabitScheduleExpansion = { events: [], blocks: [], instances: [] };
  const eventByRule = new Map<string, UnifiedEvent>();
  const activeRules = input.rules.filter(isActiveHabitRule);

  for (const rule of activeRules) {
    const ruleId = rule.id as string;
    const linkedEvent = input.events.find((event) => event.id === `habit:${ruleId}`
      || event.id === ruleId || event.sourceRef === `habit-rule:${ruleId}`);
    const event = linkedEvent ?? createHabitEvent(rule, input.campusId);
    eventByRule.set(ruleId, event);
    result.events.push(event);
  }

  const instanceByDate = new Map<string, Record<string, unknown>>(input.instances.flatMap((instance) =>
    typeof instance.ruleId === 'string' && typeof instance.date === 'string'
      ? [[`${instance.ruleId}:${instance.date}`, instance] as const] : []));
  const existingHabitBlocks = [...input.blocks];
  const dayCount = Math.max(1, Math.min(7, Math.trunc(input.days ?? 7)));

  for (let offset = 0; offset < dayCount; offset += 1) {
    const date = addDays(input.startDate, offset);
    const weekday = new Date(`${date}T12:00:00`).getDay() || 7;
    for (const rule of activeRules) {
      const ruleId = rule.id as string;
      const event = eventByRule.get(ruleId);
      if (!event || !isScheduledOn(rule, date, weekday)) continue;
      const instanceKey = `${ruleId}:${date}`;
      const currentInstance = instanceByDate.get(instanceKey);
      if (currentInstance?.status !== 'done' && currentInstance?.status !== 'skipped'
        && !currentInstance && !result.instances.some((item) => item.ruleId === ruleId && item.date === date)) {
        const instance = { id: todayHabitInstanceId(ruleId, date), ruleId,
          campusId: event.campusId ?? input.campusId, date, status: 'planned',
          title: event.title, durationMin: event.durationMin };
        result.instances.push(instance);
        instanceByDate.set(instanceKey, instance);
      }
      if (currentInstance?.status === 'done' || currentInstance?.status === 'skipped') continue;
      const eventId = event.id;
      if (existingHabitBlocks.some((block) => block.date === date
        && (block.ruleId === ruleId || block.eventId === eventId))) continue;

      const dateGaps = preferredGaps(input.gaps.filter((gap) => gap.date === date), rule.timePreference);
      if (!dateGaps.length) continue;
      const scheduled = autoScheduleEventsAntiBurnout([event], dateGaps,
        existingHabitBlocks.filter((block) => block.date === date),
        input.restRules, []).placedBlocks.filter((block) => block.eventId === eventId);
      const totalMinutes = scheduled.reduce((sum, block) => sum + block.endMin - block.startMin, 0);
      if (totalMinutes !== event.durationMin) continue;
      const candidate = scheduled.map((block) => ({ ...block, id: `habit-block:${ruleId}:${date}:${block.startMin}`,
        campusId: event.campusId ?? input.campusId, ruleId, title: event.title }));
      const audit = auditPlannerBlocks([event], candidate, input.restRules, existingHabitBlocks);
      if (audit.ddlLocked || audit.issues.length) continue;
      result.blocks.push(...candidate);
      existingHabitBlocks.push(...candidate);
    }
  }
  return result;
}

function createHabitEvent(rule: Record<string, unknown>, campusId: string): UnifiedEvent {
  const id = `habit:${String(rule.id)}`;
  const now = new Date().toISOString();
  return {
    id,
    title: String(rule.title),
    category: 'habit',
    durationMin: Math.max(5, Math.min(480, Math.trunc(Number(rule.durationMin) || 30))),
    priority: 'MID',
    nodeId: null,
    campusId: typeof rule.campusId === 'string' ? rule.campusId : campusId,
    placeName: '',
    deadlineText: null,
    deadlineIso: null,
    credential: { kind: 'plain', code: null, note: '' },
    completed: false,
    sourceRef: `habit-rule:${String(rule.id)}`,
    createdAt: typeof rule.createdAt === 'string' ? rule.createdAt : now,
    updatedAt: typeof rule.updatedAt === 'string' ? rule.updatedAt : now,
  };
}

function isActiveHabitRule(rule: Record<string, unknown>): boolean {
  return typeof rule.id === 'string' && typeof rule.title === 'string' && rule.title.trim().length > 0
    && rule.status !== 'paused' && Number.isFinite(Number(rule.durationMin));
}

function isScheduledOn(rule: Record<string, unknown>, date: string, weekday: number): boolean {
  if (typeof rule.startDate === 'string' && date < rule.startDate) return false;
  if (typeof rule.endDate === 'string' && date > rule.endDate) return false;
  if (Array.isArray(rule.exceptions) && rule.exceptions.includes(date)) return false;
  return Array.isArray(rule.weekdays) && rule.weekdays.includes(weekday);
}

function preferredGaps(gaps: readonly PlannerGap[], preference: unknown): PlannerGap[] {
  const range: Record<string, [number, number]> = {
    morning: [360, 720], afternoon: [720, 1080], evening: [1080, 1320], any: [0, 1440],
  };
  const [lower, upper] = range[String(preference)] ?? range.any;
  return gaps.flatMap((gap) => {
    const start = Math.max(gap.usableStartMin ?? gap.startMin, lower);
    const end = Math.min(gap.usableEndMin ?? gap.endMin, upper);
    return end > start ? [{ ...gap, usableStartMin: start, usableEndMin: end }] : [];
  });
}

function addDays(date: string, days: number): string {
  const next = new Date(`${date}T12:00:00`);
  next.setDate(next.getDate() + days);
  return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
}
