import * as Crypto from 'expo-crypto';
import { callLlmJson } from './mobile-llm.ts';
import type { CampusProfileV2, RestRules, ScheduledBlock, UnifiedEvent } from '../domain/contracts.ts';
import {
  dispatchUnifiedAgentCommand,
  calculatePlannerFreeRestMin,
  runMobileMultiAgentPipeline,
  type AgentCommand,
  type AgentPlanningContext,
  type AgentStage,
  type AgentStageListener,
  type UnifiedAgentResult,
} from '../domain/mobile-multi-agent.ts';
import {
  auditPlannerBlocks,
  autoScheduleEventsAntiBurnout,
  estimateEventLocally,
  parseNaturalPlanCommand,
  redactEventCredentials,
  type PlannerGap,
} from '../domain/planner-v2.ts';
import { todayHabitInstanceId, type TodayHabitEntry } from '../domain/today-habits.ts';
import { expandHabitRulesForWeek } from '../domain/habit-schedule.ts';

export type MobileAgentRuntimeContext = {
  campus: CampusProfileV2;
  events: UnifiedEvent[];
  blocks: ScheduledBlock[];
  gaps: PlannerGap[];
  restRules: RestRules;
  todayHabits: TodayHabitEntry[];
  habitRules?: Array<Record<string, unknown>>;
  habitInstances?: Array<Record<string, unknown>>;
};

type ConstraintFields = { earliestStartMin?: number; latestEndMin?: number; blockedWeekdays?: number[];
  avoidWindows?: Array<{ date: string; startMin: number; endMin: number }>;
  afterEventRef?: string; splittable: boolean; minChunkMin: number };
type MobileStructuredData = {
  intent: Record<string, unknown>;
  taskConstraints: Map<string, ConstraintFields>;
  events: UnifiedEvent[];
  habitRules: Array<Record<string, unknown>>;
  habitInstances: Array<Record<string, unknown>>;
  skipInstance: Record<string, unknown> | null;
  skipTitle: string;
  replaceBlockIds: string[];
};
type MobilePlanData = {
  blocks: ScheduledBlock[];
  replaceBlockIds: string[];
  rationale: string;
  tradeoffs: string[];
};

export async function dispatchMobileAgentCommand(
  command: AgentCommand,
  runtime: MobileAgentRuntimeContext,
  desktop: (command: AgentCommand, onStage?: AgentStageListener) => Promise<unknown | null>,
  hasMobileKey: () => Promise<boolean>,
  onStage?: AgentStageListener,
): Promise<UnifiedAgentResult> {
  const result = await dispatchUnifiedAgentCommand(command, {
    desktop,
    hasMobileKey,
    mobile: (input) => runMobileLlmPipeline(input, runtime, onStage),
    local: (input, reason) => runLocalFallback(input, runtime, reason, onStage),
    onStage,
  });
  if (result.preview.skipInstance || result.preview.deletePreview) return result;

  const requestedRules = result.preview.habitRules.filter(isPlainRecord);
  const allRules = [...new Map([...(runtime.habitRules ?? []), ...requestedRules]
    .filter((rule) => typeof rule.id === 'string')
    .map((rule) => [String(rule.id), rule])).values()];
  if (!allRules.length) return result;
  const expansion = expandHabitRulesForWeek({ rules: allRules, events: runtime.events,
    blocks: [...runtime.blocks, ...result.preview.blocks.filter(isPlainRecord) as unknown as ScheduledBlock[]],
    gaps: runtime.gaps, instances: runtime.habitInstances ?? [],
    startDate: command.date, campusId: runtime.campus.id, restRules: runtime.restRules });
  const previewEvents = [...result.preview.events.filter(isPlainRecord), ...expansion.events];
  const previewBlocks = [...result.preview.blocks.filter(isPlainRecord), ...expansion.blocks];
  const replaced = new Set(result.preview.replaceBlockIds ?? []);
  const auditEvents = [...runtime.events, ...previewEvents.filter(isUnifiedEvent)];
  const finalAudit = auditPlannerBlocks(auditEvents, previewBlocks as ScheduledBlock[], runtime.restRules,
    runtime.blocks.filter((block) => !replaced.has(block.id)));
  const issues = [...new Set([...result.audit.issues, ...finalAudit.issues,
    ...(finalAudit.ddlLocked ? ['习惯排程触及硬约束'] : [])])];
  result.preview = {
    ...result.preview,
    events: previewEvents,
    habitInstances: [...result.preview.habitInstances.filter(isPlainRecord), ...expansion.instances],
    blocks: previewBlocks,
    needsConfirm: result.preview.needsConfirm || expansion.blocks.length > 0 || requestedRules.length > 0,
  };
  result.audit = { ...result.audit, passed: result.audit.passed && !issues.length, issues };
  if (!result.audit.passed) result.status = 'audit_blocked';
  return result;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUnifiedEvent(value: unknown): value is UnifiedEvent {
  return isPlainRecord(value) && typeof value.id === 'string' && typeof value.title === 'string'
    && typeof value.durationMin === 'number' && typeof value.completed === 'boolean';
}

export async function runMobileLlmPipeline(
  command: AgentCommand,
  runtime: MobileAgentRuntimeContext,
  onStage?: AgentStageListener,
): Promise<UnifiedAgentResult> {
  const activeEvents = runtime.events.filter((event) => !event.completed);
  const existingBlocks = runtime.blocks.filter((block) => block.status !== 'bumped');
  const context: AgentPlanningContext = {
    date: command.date,
    pressure: command.pressure,
    campusId: runtime.campus.id,
    events: activeEvents.map((event) => ({
      id: event.id, title: redactEventCredentials(event.title).text, category: event.category,
      durationMin: event.durationMin, priority: event.priority, deadlineIso: event.deadlineIso,
    })),
    gaps: runtime.gaps.map(({ id, date, startMin, endMin, usableStartMin, usableEndMin }) => ({
      id, date, startMin, endMin, usableStartMin, usableEndMin,
    })),
    existingBlocks: existingBlocks.map(({ id, eventId, date, startMin, endMin, status, source, ruleId }) => ({ id, eventId, date, startMin, endMin, status, source, ruleId })),
    restRules: runtime.restRules,
    todayHabits: runtime.todayHabits.map(({ ruleId, title, durationMin, status }) => ({
      ruleId, title: redactEventCredentials(title).text, durationMin, status,
    })),
  };
  const privateCredential = redactEventCredentials(command.text).credential;

  return runMobileMultiAgentPipeline<MobileStructuredData, MobilePlanData>(command, context, {
    route: async (safeText, safeContext) => {
      const response = await callLlmJson<{ intent: string; confidence?: number; summary?: string; clarify_question?: string; clarify_options?: Array<{label:string;prompt:string}>; clarify_kind?: string; action?: string; scope?: string; target_title?: string; unfinished_only?: boolean; delete_preview?: Record<string, unknown> }>(
        '你是 SLOTGRID 总控意图路由 Agent。仅根据当前脱敏文本返回 JSON。intent 只能是 create_tasks、upsert_habit_rule、plan_today、negotiate_today、skip_today、delete_or_pause、clarify。删除/清空/暂停/取消待办使用delete_or_pause，明确时返回 action、scope(today_auto/events/habits/events_and_habits/named)、target_title、unfinished_only；歧义时clarify并返回2-3个含完整新指令的clarify_options。未知线下地点给校园候选。输出intent、confidence、summary、clarify_question、clarify_kind、clarify_options、action、scope、target_title、unfinished_only，不引用记忆。',
        JSON.stringify({ text: safeText, date: command.date, pressure: command.pressure,
          events: safeContext.events, todayHabits: safeContext.todayHabits,
          campusCandidates: runtime.campus.nodes.slice(0, 3).map(({ id, name, code, aliases }) => ({ id, name, code, aliases })) }), { timeoutMs: 25_000, thinkingMode: 'disabled' },
      );
      const data = { ...response.data };
      if (data.intent === 'delete_or_pause') {
        const text = safeText;
        const batch = /全部|所有|清空|全删/.test(text);
        let scope = data.scope;
        if (!scope && /今天|今日/.test(text) && /排程|积木/.test(text)) scope = 'today_auto';
        if (!scope && batch) scope = /待办|事件|任务/.test(text) && /习惯/.test(text) ? 'events_and_habits'
          : /习惯/.test(text) ? 'habits' : /待办|事件|任务/.test(text) ? 'events' : '';
        const pausing = data.action === 'pause' || /暂停/.test(text);
        const groups: { events: Array<Record<string, unknown>>; habit_rules: Array<Record<string, unknown>>; blocks: Array<Record<string, unknown>> } = { events: [], habit_rules: [], blocks: [] };
        for (const event of runtime.events.filter(item => !data.unfinished_only && !/未完成/.test(text) || !item.completed)) {
          if (!pausing && ((scope === 'events' || scope === 'events_and_habits') && batch
            || scope === 'named' && (text.includes(event.title) || data.target_title === event.title))) groups.events.push({ id: event.id, title: event.title });
        }
        for (const rule of runtime.habitRules ?? []) {
          if (rule.status === 'paused') continue;
          if ((scope === 'habits' || scope === 'events_and_habits') && batch
            || scope === 'named' && typeof rule.title === 'string' && (text.includes(rule.title) || data.target_title === rule.title)) {
            groups.habit_rules.push({ id: rule.id, title: rule.title });
          }
        }
        if (scope === 'today_auto' || pausing || groups.events.length || groups.habit_rules.length) {
          const eventIds = new Set(groups.events.map(item => item.id));
          const ruleIds = new Set(groups.habit_rules.map(item => item.id));
          for (const block of safeContext.existingBlocks ?? []) {
            const todayBlock = scope === 'today_auto' && block.date === command.date && block.status === 'placed' && block.source === 'auto';
            if (todayBlock || eventIds.has(block.eventId) || ruleIds.has((block as unknown as Record<string, unknown>).ruleId)) {
              groups.blocks.push({ id: block.id, eventId: block.eventId, date: block.date, startMin: block.startMin, endMin: block.endMin });
            }
          }
        }
        const total = Object.values(groups).reduce((sum, items) => sum + items.length, 0);
        if (total > 0) data.delete_preview = { items: groups, total_count: total,
          high_risk_batch: batch || total >= 3, action: pausing ? 'pause' : 'delete', protected_note: '正式学期课表已锁定保护' };
        else {
          data.intent = 'clarify'; data.clarify_kind = 'delete';
          data.clarify_question = '请明确要删除或暂停的目标与范围。';
          data.clarify_options = [{ label: '仅清空今日自动排程积木', prompt: '仅清空今日自动排程积木' },
            { label: '删除全部未完成待办与习惯规则', prompt: '删除全部未完成待办与习惯规则' }];
        }
        data.scope = scope;
      }
      return { data, model: response.model, summary: response.data.summary || `已识别为 ${data.intent}` };
    },
    structure: async (safeText, route, safeContext) => {
      const todayHabits = safeContext.todayHabits ?? [];
      const response = await callLlmJson<{
        tasks?: Array<Record<string, unknown>>;
        habit_rules?: Array<Record<string, unknown>>;
        skip_rule_id?: string;
        replace_block_ids?: string[];
      }>(
        '你是 SLOTGRID 任务与长期习惯结构化 Agent。仅根据当前脱敏文本、意图、已有任务、今日习惯与计划积木，输出严格 JSON。字段 tasks、habit_rules、skip_rule_id、replace_block_ids。task 含 id、title、category、durationMin、priority、deadline、nodeId、earliestStartMin(0-1439)、latestEndMin(1-1440)、blockedWeekdays(ISO1-7[])、avoidWindows([{date,startMin,endMin}])、afterEventRef(前置task.id)、splittable(bool)、minChunkMin(默认25)。遵循用户明确的拆分意图，否则fixed/errand/habit或时长<45分钟不可拆，其余常识判断，不确定false。habit_rule 含 id（修改已有时提供）、title、durationMin、frequency(daily/weekly)、weekdays(ISO 1-7)、timePreference、fixedTime、exceptions。只在用户明确要求移动或调整时填写 replace_block_ids，且只能使用给定的已有积木 ID。',
        JSON.stringify({ text: safeText, intent: route, date: command.date,
          events: safeContext.events, todayHabits: safeContext.todayHabits,
          campusCandidates: runtime.campus.nodes.map(({ id, name, code, aliases }) => ({ id, name, code, aliases })),
          existingBlocks: safeContext.existingBlocks }), { timeoutMs: 25_000, thinkingMode: 'disabled' },
      );
      const nowIso = new Date().toISOString();
      const structured: MobileStructuredData = { intent: asRecord(route), taskConstraints: new Map(), events: [], habitRules: [], habitInstances: [], skipInstance: null,
        skipTitle: '', replaceBlockIds: normalizeAllowedIds(response.data.replace_block_ids, existingBlocks) };
      const rawTasks = Array.isArray(response.data.tasks) ? response.data.tasks : [];
      const tasksByRef = new Map<string, string>();
      const clauses = safeText.split(/[，,；;。.!！\n]+/).map((part) => part.trim()).filter(Boolean);
      const credential = privateCredential;
      for (const [index, item] of rawTasks.entries()) {
        const title = safeTitle(item.title);
        if (!title) continue;
        const category = eventCategory(item.category, clauses[index] || safeText);
        const durationMin = boundedNumber(item.durationMin, 45, 5, 480);
        const deadlineIso = normalizeDeadline(item.deadline, command.date, category);
        const nodeId = runtime.campus.nodes.find((node) => [node.id, node.name, node.code, ...node.aliases]
          .some((alias) => alias && String(item.nodeId || '').includes(alias)))?.id ?? null;
        const id = typeof item.id === 'string' ? item.id : Crypto.randomUUID();
        tasksByRef.set(id, id); tasksByRef.set(title, id);
        const taskConstraints = normalizeTaskConstraints(item, category, durationMin, safeText);
        structured.taskConstraints.set(id, taskConstraints);
        structured.events.push({
          id, title, category, durationMin,
          ...taskConstraints,
          priority: item.priority === 'HIGH' || item.priority === 'LOW' ? item.priority : 'MID',
          nodeId, campusId: nodeId ? runtime.campus.id : null,
          placeName: runtime.campus.nodes.find((node) => node.id === nodeId)?.name ?? '',
          deadlineText: deadlineIso ? String(item.deadline || deadlineIso) : null, deadlineIso,
          credential: category === 'errand' && credential.code ? credential : { kind: 'plain', code: null, note: '' },
          completed: false, aiEstimated: true, createdAt: nowIso, updatedAt: nowIso,
        });
      }
      for (const task of structured.events) {
        const rule = structured.taskConstraints.get(task.id);
        if (rule?.afterEventRef) {
          rule.afterEventRef = tasksByRef.get(rule.afterEventRef) ?? rule.afterEventRef;
          task.afterEventRef = rule.afterEventRef;
        }
      }
      for (const item of Array.isArray(response.data.habit_rules) ? response.data.habit_rules : []) {
        const title = safeTitle(item.title);
        if (!title) continue;
        const frequency = item.frequency === 'weekly' ? 'weekly' : 'daily';
        const weekdays = normalizeWeekdays(item.weekdays, frequency);
        const known = todayHabits.find((habit) => habit.title === title);
        const id = typeof item.id === 'string' ? item.id : known?.ruleId || Crypto.randomUUID();
        const rule = {
          id, campusId: runtime.campus.id, title,
          durationMin: boundedNumber(item.durationMin, 30, 5, 480), frequency, weekdays,
          timePreference: ['morning', 'afternoon', 'evening'].includes(String(item.timePreference)) ? item.timePreference : 'any',
          fixedTime: item.fixedTime === true, exceptions: Array.isArray(item.exceptions) ? item.exceptions.filter((day) => typeof day === 'string') : [],
          startDate: command.date, endDate: null, status: 'active', source: 'mobile', createdAt: nowIso, updatedAt: nowIso,
        };
        structured.habitRules.push(rule);
        if (weekdays.includes(new Date(`${command.date}T12:00:00`).getDay() || 7)) {
          structured.habitInstances.push({ id: todayHabitInstanceId(id, command.date), ruleId: id,
            campusId: runtime.campus.id, date: command.date, status: 'planned', title,
            durationMin: rule.durationMin, timePreference: rule.timePreference });
        }
      }
      const skipRuleId = typeof response.data.skip_rule_id === 'string' ? response.data.skip_rule_id : '';
      const skipIntent = structured.intent.intent === 'skip_today';
      const skippedHabit = todayHabits.find((habit) => habit.ruleId === skipRuleId)
        ?? (skipIntent ? todayHabits.find((habit) => safeText.includes(habit.title))
          ?? (todayHabits.length === 1 ? todayHabits[0] : undefined) : undefined);
      if (skippedHabit) {
        const entry = runtime.todayHabits.find((habit) => habit.ruleId === skippedHabit.ruleId);
        if (entry) structured.skipInstance = { id: entry.id, ruleId: entry.ruleId,
          campusId: entry.campusId, date: entry.date, status: 'skipped' };
        structured.skipTitle = skippedHabit.title;
      }
      return { data: structured, model: response.model,
        summary: `结构化 ${structured.events.length} 个任务与 ${structured.habitRules.length} 条习惯规则` };
    },
    plan: async (structure, safeContext, issues) => {
      const allEvents = [...activeEvents, ...structure.events];
      if (structure.skipInstance) return { data: { blocks: [], replaceBlockIds: [], rationale: '仅跳过今天的习惯实例', tradeoffs: [] },
        model: 'rule-router', rationale: '仅跳过今天的习惯实例', tradeoffs: [] };
      const response = await callLlmJson<{
        blocks?: Array<Record<string, unknown>>;
        replace_block_ids?: string[];
        rationale?: string;
        tradeoffs?: string[];
      }>(
        '你是 SLOTGRID 排程规划 Agent。只输出 JSON，字段 blocks、replace_block_ids、rationale、tradeoffs。blocks 每项含 event_ref、date、gap_id、start_min、end_min。严格遵循每项任务的 earliestStartMin、latestEndMin、blockedWeekdays、avoidWindows、afterEventRef。能整块绝不拆。仅 splittable=true 且没有单段能放下任务时才拆分，每段至少 minChunkMin，且所有段合计严格等于任务时长。只使用给定空窗，遵守硬截止、午休、静默时段、通勤和已有积木。修订时根据 audit_errors 逐项修复。除非已有积木 ID 在 replace_block_ids 中，否则必须保留它们。',
        JSON.stringify({ date: command.date, pressure: command.pressure, intent: structure.intent,
          constraints: [...structure.taskConstraints.entries()].map(([eventRef, value]) => ({ eventRef, ...value })),
          events: allEvents.map((event) => ({ id: event.id, title: redactEventCredentials(event.title).text,
            category: event.category, durationMin: event.durationMin, priority: event.priority, deadlineIso: event.deadlineIso })),
          gaps: safeContext.gaps, existingBlocks: safeContext.existingBlocks, restRules: runtime.restRules,
          audit_errors: issues }), { timeoutMs: 25_000, thinkingMode: 'default' },
      );
      const eventById = new Map(allEvents.map((event) => [event.id, event]));
      const gapById = new Map(runtime.gaps.map((gap) => [gap.id, gap]));
      const blocks = (Array.isArray(response.data.blocks) ? response.data.blocks : []).flatMap((item) => {
        const eventId = typeof item.event_ref === 'string' ? item.event_ref : typeof item.eventId === 'string' ? item.eventId : '';
        const gapId = typeof item.gap_id === 'string' ? item.gap_id : typeof item.gapId === 'string' ? item.gapId : '';
        const event = eventById.get(eventId), gap = gapById.get(gapId);
        const date = typeof item.date === 'string' ? item.date : '';
        const startMin = Number(item.start_min ?? item.startMin), endMin = Number(item.end_min ?? item.endMin);
        if (!event || !gap || gap.date !== date || !Number.isInteger(startMin) || !Number.isInteger(endMin)) return [];
        return [{ id: Crypto.randomUUID(), eventId, date, gapId, startMin, endMin, partIndex: 1, partTotal: 1,
          campusId: runtime.campus.id, status: 'placed' as const, source: 'auto' as const, updatedAt: new Date().toISOString() }];
      });
      const partsByEvent = new Map<string, ScheduledBlock[]>();
      for (const block of blocks) partsByEvent.set(block.eventId, [...(partsByEvent.get(block.eventId) ?? []), block]);
      for (const parts of partsByEvent.values()) {
        parts.sort((left, right) => left.date.localeCompare(right.date) || left.startMin - right.startMin);
        parts.forEach((block, index) => { block.partIndex = index + 1; block.partTotal = parts.length; });
      }
      const replaceBlockIds = normalizeAllowedIds(response.data.replace_block_ids, existingBlocks);
      return { data: { blocks, replaceBlockIds,
        rationale: boundedText(response.data.rationale, '按可用空窗生成排程预览'),
        tradeoffs: normalizeStrings(response.data.tradeoffs) }, model: response.model,
        rationale: boundedText(response.data.rationale, '按可用空窗生成排程预览'),
        tradeoffs: normalizeStrings(response.data.tradeoffs) };
    },
    audit: async (structure, plan) => {
      if (structure.skipInstance) return { passed: true, issues: [], codes: [] };
      const issueCodes: string[] = [];
      const issues: string[] = [];
      const allEvents = [...activeEvents, ...structure.events];
      const eventById = new Map(allEvents.map((event) => [event.id, event]));
      const gapById = new Map(runtime.gaps.map((gap) => [gap.id, gap]));
      const constraints = structure.taskConstraints;
      const replaced = new Set(plan.replaceBlockIds);
      if (plan.replaceBlockIds.some((id) => !existingBlocks.some((block) => block.id === id))) {
        issueCodes.push('UNKNOWN_REPLACEMENT'); issues.push('替换积木不属于当前本机日程。');
      }
      for (const block of plan.blocks) {
        const event = eventById.get(block.eventId), gap = gapById.get(block.gapId);
        if (!event || !gap || gap.date !== block.date || block.startMin < gap.startMin || block.endMin > gap.endMin) {
          issueCodes.push('OUT_OF_GAP'); issues.push('候选积木超出真实空窗。');
          continue;
        }
        if (block.endMin - block.startMin !== event.durationMin && !structure.taskConstraints.get(event.id)?.splittable) {
          issueCodes.push('INVALID_DURATION'); issues.push(`${event.title} 时长与任务要求不一致。`);
        }
      }
      const blocksByEvent = new Map<string, ScheduledBlock[]>();
      for (const block of plan.blocks) blocksByEvent.set(block.eventId, [...(blocksByEvent.get(block.eventId) ?? []), block]);
      const finishByEvent = new Map<string, { date: string; endMin: number }>();
      for (const block of [...existingBlocks.filter(item => !replaced.has(item.id)), ...plan.blocks]) {
        const previous = finishByEvent.get(block.eventId);
        if (!previous || block.date > previous.date || (block.date === previous.date && block.endMin > previous.endMin)) {
          finishByEvent.set(block.eventId, { date: block.date, endMin: block.endMin });
        }
      }
      for (const [eventId, rule] of constraints) {
        const parts = blocksByEvent.get(eventId) ?? [], event = eventById.get(eventId);
        if (!event) continue;
        if (parts.some((block) => block.startMin < (rule.earliestStartMin ?? 0)
          || block.endMin > (rule.latestEndMin ?? 1440)
          || rule.blockedWeekdays?.includes(new Date(block.date + 'T12:00:00').getDay() || 7))) {
          issueCodes.push('TIME_WINDOW_VIOLATION'); issues.push(event.title + '超出时间窗或命中禁排星期。');
        }
        if (parts.some((block) => rule.avoidWindows?.some((window) => window.date === block.date
          && block.startMin < window.endMin && window.startMin < block.endMin))) {
          issueCodes.push('AVOID_WINDOW_VIOLATION'); issues.push(event.title + '与避让时段重叠。');
        }
        const totalDuration = parts.reduce((sum, block) => sum + block.endMin - block.startMin, 0);
        if (rule.splittable && parts.length > 0 && (totalDuration !== event.durationMin
          || (parts.length > 1 && parts.some((block) => block.endMin - block.startMin < rule.minChunkMin)))) {
          issueCodes.push('INVALID_DURATION'); issues.push(event.title + '?????????????');
        }
        if (!rule.splittable && (parts.length > 1 || (parts.length > 0
          && parts.reduce((sum, block) => sum + block.endMin - block.startMin, 0) !== event.durationMin))) {
          issueCodes.push('UNSPLITTABLE_TASK_SPLIT'); issues.push(event.title + '不可拆分，时长不足。');
        }
        const predecessorEnd = rule.afterEventRef ? finishByEvent.get(rule.afterEventRef) : undefined;
        if (rule.afterEventRef && parts.some((block) => !predecessorEnd || block.date < predecessorEnd.date
          || (block.date === predecessorEnd.date && block.startMin < predecessorEnd.endMin))) {
          issueCodes.push('DEPENDENCY_ORDER_VIOLATION'); issues.push(event.title + '的前置任务尚未结束。');
        }
      }
      const baseBlocks = existingBlocks.filter((block) => !replaced.has(block.id));
      const audit = auditPlannerBlocks(allEvents, plan.blocks, runtime.restRules, baseBlocks);
      if (audit.ddlLocked) { issueCodes.push('HARD_DEADLINE_MISSED'); issues.push('候选排程超过硬截止时间。'); }
      for (const issue of audit.issues) { issueCodes.push('SCHEDULE_CONFLICT'); issues.push(issue); }
      const uniqueIssues = [...new Set(issues)];
      const codes = [...new Set(issueCodes)];
      return { passed: uniqueIssues.length === 0, issues: uniqueIssues, codes };
    },
    toPreview: (structure, plan, needsConfirm) => ({
      events: structure.events, habitRules: structure.habitRules, habitInstances: structure.habitInstances,
      skipInstance: structure.skipInstance,
      blocks: plan.blocks, replaceBlockIds: plan.replaceBlockIds, adjustments: plan.replaceBlockIds.map((id) => ({
        id, eventId: existingBlocks.find((block) => block.id === id)?.eventId,
        date: existingBlocks.find((block) => block.id === id)?.date, detail: '调整现有积木',
      })), needsConfirm: Boolean(needsConfirm && (structure.events.length || structure.habitRules.length
        || structure.skipInstance || plan.blocks.length || plan.replaceBlockIds.length)),
    }),
  }, onStage);
}

async function runLocalFallback(
  command: AgentCommand,
  runtime: MobileAgentRuntimeContext,
  reason: string,
  onStage?: AgentStageListener,
): Promise<UnifiedAgentResult> {
  const startedAt = monotonicNow();
  const stages: AgentStage[] = [];
  const skipRequested = /(?:今天)?(?:跳过|略过|不做)/.test(command.text);
  const requestedTitle = skipRequested ? command.text.replace(/^.*?(?:今天)?(?:跳过|略过|不做)/, '').trim() : '';
  const route = runLocalStage(onStage, 'Orchestrator', '意图路由', () => ({
    intent: skipRequested ? 'skip_today' : 'create_tasks',
    summary: skipRequested ? '识别为仅跳过今天' : `本地规则路由：${reason}`,
  }));
  stages.push(route.stage);

  const structured = runLocalStage(onStage, 'Structurer', '结构化', () => {
    if (skipRequested) {
      const skipped = runtime.todayHabits.find((habit) => !requestedTitle
        || habit.title.includes(requestedTitle) || requestedTitle.includes(habit.title))
        ?? (runtime.todayHabits.length === 1 ? runtime.todayHabits[0] : undefined);
      return { skipped, parsed: null, events: [] as UnifiedEvent[], habitRules: [] as Array<Record<string, unknown>>,
        habitInstances: [] as Array<Record<string, unknown>>, summary: skipped ? `目标习惯：${skipped.title}` : '未找到可安全匹配的今日习惯' };
    }
    const parsed = parseNaturalPlanCommand(command.text, runtime.campus, runtime.events, new Date(), []);
    const now = new Date().toISOString();
    const events = parsed.events.filter((event) => event.category !== 'habit');
    const habitRules = parsed.events.filter((event) => event.category === 'habit').map((event) => ({
      id: event.id, campusId: runtime.campus.id, title: event.title, durationMin: event.durationMin,
      frequency: /每周/.test(command.text) ? 'weekly' : 'daily',
      weekdays: /每周/.test(command.text) ? event.recurrence?.weekdays?.length ? event.recurrence.weekdays : [1] : [1, 2, 3, 4, 5, 6, 7],
      timePreference: event.recurrence?.timePref ?? 'any', fixedTime: false, exceptions: [], startDate: command.date,
      endDate: null, status: 'active', source: 'mobile', createdAt: now, updatedAt: now,
    }));
    const habitInstances = habitRules.filter((rule) => (rule.weekdays as number[]).includes(new Date(`${command.date}T12:00:00`).getDay() || 7))
      .map((rule) => ({ id: todayHabitInstanceId(String(rule.id), command.date), ruleId: rule.id,
        campusId: runtime.campus.id, date: command.date, status: 'planned', title: rule.title,
        durationMin: rule.durationMin }));
    return { skipped: undefined, parsed, events, habitRules, habitInstances,
      summary: `识别 ${events.length} 个任务和 ${habitRules.length} 条习惯` };
  });
  stages.push(structured.stage);

  const planned = runLocalStage(onStage, 'Planner', '规划', () => {
    if (skipRequested) return { blocks: [] as ScheduledBlock[], summary: structured.value.skipped
      ? '仅更新当天习惯实例，不调整其他排程' : '等待明确要跳过的今日习惯' };
    const pendingEvents = [...runtime.events.filter((event) => !event.completed), ...structured.value.events] as UnifiedEvent[];
    const schedule = autoScheduleEventsAntiBurnout(pendingEvents, runtime.gaps, runtime.blocks, runtime.restRules, []);
    return { blocks: schedule.placedBlocks, summary: `本地生成 ${schedule.placedBlocks.length} 个候选块` };
  });
  stages.push(planned.stage);

  const pendingEvents = [...runtime.events.filter((event) => !event.completed), ...structured.value.events] as UnifiedEvent[];
  const audited = runLocalStage(onStage, 'Zero-Memory Auditor', '零记忆审计', () => {
    if (skipRequested) return { passed: true, issues: [] as string[], summary: structured.value.skipped ? '只修改当天习惯实例' : '无可提交变更' };
    const check = auditPlannerBlocks(pendingEvents, planned.value.blocks, runtime.restRules,
      runtime.blocks.filter((block) => block.status !== 'bumped'));
    const issues = [...check.issues, ...(check.ddlLocked ? ['候选排程超过硬截止时间。'] : [])];
    return { passed: issues.length === 0, issues, summary: issues.length ? '本地审计发现硬约束问题' : '硬约束审计通过' };
  });
  stages.push(audited.stage);

  const skipInstance = structured.value.skipped ? {
    id: structured.value.skipped.id, ruleId: structured.value.skipped.ruleId,
    campusId: structured.value.skipped.campusId, date: structured.value.skipped.date,
    status: 'skipped', title: structured.value.skipped.title,
  } : undefined;
  const events = structured.value.events;
  const habitRules = structured.value.habitRules;
  const habitInstances = structured.value.habitInstances;
  const blocks = planned.value.blocks;
  const freeRestMin = calculatePlannerFreeRestMin(runtime.gaps, runtime.blocks, blocks);
  const preview = { events, habitRules, habitInstances, ...(skipInstance ? { skipInstance } : {}),
    blocks, adjustments: [], replaceBlockIds: [], needsConfirm: audited.value.passed && (skipRequested
      ? Boolean(skipInstance) : Boolean(events.length || habitRules.length || habitInstances.length || blocks.length)),
    ...(freeRestMin === null ? {} : { freeRestMin }) };
  const intent = skipRequested ? { intent: 'skip_today' } : structured.value.parsed?.action ?? { intent: 'create_tasks' };
  return {
    mode: 'local_fallback', source: 'local', intent, model: 'deterministic-local',
    rationale: skipRequested
      ? structured.value.skipped ? `LOCAL FALLBACK：${reason}。只标记「${structured.value.skipped.title}」今天跳过。`
        : `LOCAL FALLBACK：${reason}。请明确要跳过的今日习惯。`
      : `LOCAL FALLBACK：${reason}。按本机任务、课表空窗与休息约束生成预览。`,
    tradeoffs: [skipRequested ? '仅更新今天的习惯实例，不修改长期规则' : '本次使用本机确定性规划，不调用 LLM'],
    stages, audit: { passed: audited.value.passed, revised: false, issues: audited.value.issues }, preview,
    status: audited.value.passed ? 'awaiting_confirm' : 'audit_blocked', fallbackReason: reason,
    elapsedMs: Math.max(0, monotonicNow() - startedAt),
  };
}

function runLocalStage<T>(
  listener: AgentStageListener | undefined,
  agent: string,
  label: string,
  operation: () => T & { summary: string },
): { value: T & { summary: string }; stage: AgentStage } {
  const startedAt = monotonicNow();
  listener?.({ type: 'stage_started', stage: { agent, label, engine: 'deterministic', status: 'running', auditCodes: ['LOCAL_FALLBACK'] } });
  const value = operation();
  const durationMs = Math.max(0, monotonicNow() - startedAt);
  const stage: AgentStage = {
    agent, label, engine: 'deterministic', status: agent === 'Zero-Memory Auditor'
      ? ('passed' in value && value.passed ? 'pass' : 'blocked') : 'fallback',
    durationMs, summary: value.summary, auditCodes: agent === 'Zero-Memory Auditor'
      && 'issues' in value && Array.isArray(value.issues) && value.issues.length ? ['LOCAL_AUDIT_BLOCKED'] : ['LOCAL_FALLBACK'],
  };
  listener?.({ type: 'stage_completed', stage });
  return { value, stage };
}

function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function normalizeTaskConstraints(item: Record<string, unknown>, category: UnifiedEvent['category'],
  durationMin: number, text: string): ConstraintFields {
  const bound = (key: 'earliestStartMin' | 'latestEndMin', min: number, max: number) => {
    const value = item[key];
    return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
  };
  const blockedWeekdays = Array.isArray(item.blockedWeekdays)
    ? [...new Set(item.blockedWeekdays.filter((day): day is number => Number.isInteger(day) && day >= 1 && day <= 7))] : undefined;
  const avoidWindows = Array.isArray(item.avoidWindows) ? item.avoidWindows.flatMap((raw) => {
    const window = asRecord(raw);
    return typeof window.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(window.date)
      && Number.isInteger(window.startMin) && Number.isInteger(window.endMin)
      && Number(window.startMin) >= 0 && Number(window.endMin) <= 1440 && Number(window.startMin) < Number(window.endMin)
      ? [{ date: window.date, startMin: Number(window.startMin), endMin: Number(window.endMin) }] : [];
  }).slice(0, 32) : undefined;
  const defaultAtomic = category === 'fixed' || category === 'errand' || category === 'habit' || durationMin < 45;
  const split = item.splittable;
  return { earliestStartMin: bound('earliestStartMin', 0, 1439), latestEndMin: bound('latestEndMin', 1, 1440),
    blockedWeekdays, avoidWindows, afterEventRef: typeof item.afterEventRef === 'string' ? item.afterEventRef : undefined,
    splittable: typeof split === 'boolean' ? split : /整块|不要拆|不拆/.test(text) ? false
      : /拆成|分开安排|可以拆/.test(text) ? true : !defaultAtomic && false,
    minChunkMin: boundedNumber(item.minChunkMin, 25, 25, 1440) };
}

function normalizeAllowedIds(raw: unknown, existing: ScheduledBlock[]): string[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set(existing.filter((block) => block.status === 'placed').map((block) => block.id));
  return [...new Set(raw.filter((id): id is string => typeof id === 'string' && allowed.has(id)))];
}
function eventCategory(value: unknown, text: string): UnifiedEvent['category'] {
  if (['cycle', 'ddl', 'fixed', 'habit', 'errand'].includes(String(value))) return value as UnifiedEvent['category'];
  return /快递|取件|取货|驿站|打印|买|寄|办理/.test(text) ? 'errand'
    : /每天|每日|习惯/.test(text) ? 'habit' : /截止|ddl|报告|论文|作业/.test(text) ? 'ddl' : 'cycle';
}
function normalizeDeadline(value: unknown, date: string, category: UnifiedEvent['category']): string | null {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) return value.includes('T') ? value : `${value}T23:59:00`;
  return category === 'ddl' ? `${date}T23:59:00` : null;
}
function normalizeWeekdays(value: unknown, frequency: string): number[] {
  const weekdays = Array.isArray(value) ? [...new Set(value.filter((day): day is number => Number.isInteger(day) && day >= 1 && day <= 7))] : [];
  return weekdays.length ? weekdays : frequency === 'daily' ? [1, 2, 3, 4, 5, 6, 7] : [1];
}
function safeTitle(value: unknown): string {
  return typeof value === 'string' ? redactEventCredentials(value).text
    .replace(/\[已脱敏凭证\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100) : '';
}
function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.trunc(value))) : fallback;
}
function boundedText(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 400) : fallback;
}
function normalizeStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 12) : [];
}
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
