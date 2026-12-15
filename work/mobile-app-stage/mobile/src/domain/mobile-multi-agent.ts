import type { RestRules } from './contracts.ts';
import { redactEventCredentials } from './planner-v2.ts';

export type AgentDispatchMode = 'desktop_gateway' | 'mobile_llm' | 'local_fallback';
export type AgentStage = {
  agent: string;
  label: string;
  engine: string;
  status: string;
  durationMs: number;
  summary: string;
  auditCodes: string[];
  model?: string;
};
export type AgentStageEvent = {
  type: 'stage_started' | 'stage_completed';
  stage: Partial<AgentStage> & { agent: string; label: string };
};
export type AgentStageListener = (event: AgentStageEvent) => void;
export type AgentAudit = { passed: boolean; revised: boolean; issues: string[] };
export type AgentPreview = {
  events: unknown[];
  habitRules: unknown[];
  habitInstances: unknown[];
  skipInstance?: unknown;
  blocks: unknown[];
  adjustments: unknown[];
  replaceBlockIds?: string[];
  needsConfirm: boolean;
  freeRestMin?: number;
  deletePreview?: Record<string, unknown>;
  clarifyQuestion?: string;
  clarifyOptions?: Array<{ label: string; prompt: string }>;
};
export type UnifiedAgentResult = {
  mode: AgentDispatchMode;
  source: 'desktop_gateway' | 'mobile' | 'local';
  intent: unknown;
  model: string;
  rationale: string;
  tradeoffs: string[];
  stages: AgentStage[];
  audit: AgentAudit;
  preview: AgentPreview;
  runId?: string;
  runRevision?: number;
  batchId?: string;
  fallbackReason?: string;
  status?: string;
  clarifyQuestion?: string;
  clarifyOptions?: Array<{ label: string; prompt: string }>;
  elapsedMs?: number;
};

export type AgentCommand = {
  text: string;
  date: string;
  pressure: 'relaxed' | 'balanced' | 'sprint';
  campusId: string;
  nowMin?: number;
};

export type AgentPlanningContext = {
  date: string;
  pressure: AgentCommand['pressure'];
  campusId: string;
  events: Array<{
    id: string;
    title: string;
    category: string;
    durationMin: number;
    priority: string;
    deadlineIso: string | null;
  }>;
  gaps: Array<{ id: string; date: string; startMin: number; endMin: number }>;
  existingBlocks?: Array<{ id: string; eventId: string; date: string; startMin: number; endMin: number; status: string; source?: string; ruleId?: string }>;
  restRules?: RestRules;
  todayHabits?: Array<{ ruleId: string; title: string; durationMin: number; status: string }>;
};

export type MobilePipelineAdapters<Structure, Plan> = {
  route: (safeText: string, context: AgentPlanningContext) => Promise<{ data: unknown; model: string; summary: string }>;
  structure: (safeText: string, intent: unknown, context: AgentPlanningContext) => Promise<{ data: Structure; model: string; summary: string }>;
  plan: (structure: Structure, context: AgentPlanningContext, issues: string[]) => Promise<{ data: Plan; model: string; rationale: string; tradeoffs: string[] }>;
  audit: (structure: Structure, plan: Plan, context: AgentPlanningContext) => Promise<{ passed: boolean; issues: string[]; codes: string[] }>;
  toPreview: (structure: Structure, plan: Plan, needsConfirm: boolean) => AgentPreview;
};

export type DispatchDependencies = {
  desktop: (command: AgentCommand, onStage?: AgentStageListener) => Promise<unknown | null>;
  hasMobileKey: () => Promise<boolean>;
  mobile: (command: AgentCommand) => Promise<UnifiedAgentResult>;
  local: (command: AgentCommand, reason: string) => Promise<UnifiedAgentResult>;
  onStage?: AgentStageListener;
};

const stageLabels: Record<string, string> = {
  Orchestrator: '意图路由',
  Structurer: '结构化',
  Planner: '规划',
  'Zero-Memory Auditor': '零记忆审计',
  'Controlled Revision': '自动修订',
};

export async function dispatchUnifiedAgentCommand(
  command: AgentCommand,
  dependencies: DispatchDependencies,
): Promise<UnifiedAgentResult> {
  const startedAt = monotonicNow();
  const finish = (result: UnifiedAgentResult) => ({ ...result, elapsedMs: Math.max(0, monotonicNow() - startedAt) });
  let desktopReason = '未配对电脑';
  let desktopEventsForwarded = 0;
  try {
    const relayDesktopStage: AgentStageListener | undefined = dependencies.onStage
      ? (event) => { desktopEventsForwarded += 1; dependencies.onStage?.(event); }
      : undefined;
    const response = await dependencies.desktop(command, relayDesktopStage);
    if (response) {
      const result = normalizeDesktopResponse(response);
      if (desktopEventsForwarded === 0) emitDesktopEvents(response, result, dependencies.onStage);
      return finish(result);
    }
  } catch (error) {
    desktopReason = errorMessage(error, '电脑端不可达');
  }

  let hasMobileKey = false;
  try {
    hasMobileKey = await dependencies.hasMobileKey();
  } catch {
    return finish(await dependencies.local(command, `${desktopReason}；手机 LLM 配置不可用`));
  }
  if (hasMobileKey) {
    try {
      return finish(await dependencies.mobile(command));
    } catch (error) {
      return finish(await dependencies.local(command, `${desktopReason}；手机直连失败：${errorMessage(error, '模型调用失败')}`));
    }
  }
  return finish(await dependencies.local(command, `${desktopReason}；手机未配置 LLM Key`));
}

export async function runMobileMultiAgentPipeline<Structure, Plan>(
  command: AgentCommand,
  context: AgentPlanningContext,
  adapters: MobilePipelineAdapters<Structure, Plan>,
  onStage?: AgentStageListener,
): Promise<UnifiedAgentResult> {
  const pipelineStartedAt = monotonicNow();
  const safeText = redactEventCredentials(command.text).text;
  const stages: AgentStage[] = [];

  const routeStarted = startStage(onStage, 'Orchestrator', stageLabels.Orchestrator, 'llm');
  const route = await adapters.route(safeText, context);
  stages.push(completeStage(onStage, routeStarted, 'Orchestrator', stageLabels.Orchestrator, 'llm', 'ok', route.summary, [], route.model));


  if (asRecord(route.data).intent === 'clarify') {
    for (const agent of ['Structurer', 'Planner', 'Zero-Memory Auditor']) {
      stages.push({ agent, label: stageLabels[agent], engine: 'deterministic',
        status: agent === 'Zero-Memory Auditor' ? 'idle' : 'skipped', durationMs: 0,
        summary: '', auditCodes: [] });
    }
    const clarification = asRecord(route.data);
    return { mode: 'mobile_llm', source: 'mobile', intent: route.data, model: '',
      rationale: route.summary, tradeoffs: [], stages, audit: { passed: true, revised: false, issues: [] },
      preview: { events: [], habitRules: [], habitInstances: [], blocks: [], adjustments: [], needsConfirm: false },
      status: 'awaiting_confirm', clarifyQuestion: text(clarification.clarify_question),
      clarifyOptions: normalizeClarifyOptions(clarification.clarify_options),
      elapsedMs: Math.max(0, monotonicNow() - pipelineStartedAt) };
  }
  if (asRecord(route.data).intent === 'delete_or_pause') {
    for (const agent of ['Structurer', 'Planner', 'Zero-Memory Auditor']) {
      stages.push({ agent, label: stageLabels[agent], engine: 'deterministic',
        status: agent === 'Zero-Memory Auditor' ? 'idle' : 'skipped', durationMs: 0,
        summary: '', auditCodes: [] });
    }
    const deletion = asRecord(route.data).delete_preview;
    return { mode: 'mobile_llm', source: 'mobile', intent: route.data, model: '',
      rationale: route.summary, tradeoffs: [], stages, audit: { passed: true, revised: false, issues: [] },
      preview: { events: [], habitRules: [], habitInstances: [], blocks: [], adjustments: [],
        deletePreview: deletion && typeof deletion === 'object' ? deletion as Record<string, unknown> : undefined,
        needsConfirm: Boolean(asRecord(deletion).total_count) },
      status: 'awaiting_confirm', elapsedMs: Math.max(0, monotonicNow() - pipelineStartedAt) };
  }
  const structureStarted = startStage(onStage, 'Structurer', stageLabels.Structurer, 'llm');
  const structured = await adapters.structure(safeText, route.data, context);
  stages.push(completeStage(onStage, structureStarted, 'Structurer', stageLabels.Structurer, 'llm', 'ok', structured.summary, [], structured.model));

  let plan: Awaited<ReturnType<typeof adapters.plan>>;
  let audit: Awaited<ReturnType<typeof adapters.audit>> = { passed: false, issues: [], codes: [] };
  let revised = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let revisionStarted: number | null = null;
    if (attempt > 0) {
      revisionStarted = startStage(onStage, 'Controlled Revision', stageLabels['Controlled Revision'], 'llm');
      stages.push(completeStage(onStage, revisionStarted, 'Controlled Revision', stageLabels['Controlled Revision'], 'llm',
        'completed', '已将审计问题回传规划 Agent', audit.codes));
    }
    const planStarted = startStage(onStage, 'Planner', stageLabels.Planner, 'llm');
    plan = await adapters.plan(structured.data, context, attempt === 0 ? [] : audit.issues);
    stages.push(completeStage(onStage, planStarted, 'Planner', stageLabels.Planner, 'llm',
      attempt === 0 ? 'ok' : 'revision', plan.rationale, attempt === 0 ? [] : audit.codes, plan.model));
    const auditStarted = startStage(onStage, 'Zero-Memory Auditor', stageLabels['Zero-Memory Auditor'], 'deterministic');
    audit = await adapters.audit(structured.data, plan.data, context);
    stages.push(completeStage(onStage, auditStarted, 'Zero-Memory Auditor', stageLabels['Zero-Memory Auditor'], 'deterministic',
      audit.passed ? 'pass' : 'blocked', audit.passed ? '硬约束审计通过' : `发现 ${audit.issues.length} 项硬约束问题`, audit.codes));
    if (audit.passed || attempt === 1) break;
    revised = true;
  }

  const preview = adapters.toPreview(structured.data, plan!.data, audit!.passed);
  const freeRestMin = calculatePlannerFreeRestMin(context.gaps, context.existingBlocks ?? [], preview.blocks);
  if (freeRestMin !== null) preview.freeRestMin = freeRestMin;
  return {
    mode: 'mobile_llm', source: 'mobile', intent: route.data, model: plan!.model,
    rationale: plan!.rationale, tradeoffs: plan!.tradeoffs, stages,
    audit: { passed: audit!.passed, revised, issues: audit!.issues },
    preview,
    status: audit!.passed ? 'awaiting_confirm' : 'audit_blocked',
    elapsedMs: Math.max(0, monotonicNow() - pipelineStartedAt),
  };
}

export function normalizeDesktopResponse(value: unknown): UnifiedAgentResult {
  const body = asRecord(value);
  const run = asRecord(body.run);
  const result = asRecord(body.result);
  const auditRecord = asRecord(result.audit);
  const auditErrors = Array.isArray(auditRecord.errors) ? auditRecord.errors : [];
  const revised = asRecord(result.auditComparison).revisionApplied === true;
  const fallbackReason = text(result.fallback_reason);
  const mode: AgentDispatchMode = fallbackReason ? 'local_fallback' : 'desktop_gateway';
  const stages = (Array.isArray(result.stages) ? result.stages : []).map((raw): AgentStage => {
    const stage = asRecord(raw);
    const agent = text(stage.agent, 'Agent');
    return {
      agent, label: stageLabels[agent] ?? agent,
      engine: text(stage.engine, 'unknown'), status: text(stage.status, 'unknown'),
      durationMs: finite(stage.duration_ms), summary: text(stage.summary),
      auditCodes: strings(stage.audit_codes), model: text(stage.model),
    };
  });
  const intent = result.intent ?? null;
  const preview: AgentPreview = {
    events: list(result.events), habitRules: list(result.habit_rules), habitInstances: list(result.habit_instances),
    skipInstance: result.skip_instance ?? null,
    blocks: list(result.blocks), adjustments: list(result.diffs),
    replaceBlockIds: list(result.replace_block_ids).filter((item): item is string => typeof item === 'string'),
    deletePreview: asRecord(result.delete_preview).items ? asRecord(result.delete_preview) : undefined,
    needsConfirm: text(result.status, text(run.status)) === 'awaiting_confirm' && auditRecord.passed !== false
      && Boolean(list(result.events).length || list(result.habit_rules).length || list(result.habit_instances).length
        || result.skip_instance || list(result.blocks).length || list(result.diffs).length || asRecord(result.delete_preview).total_count),
  };
  const freeRestMin = calculatePlannerFreeRestMin(
    list(result.gaps) as AgentPlanningContext['gaps'], [], list(result.blocks),
    typeof result.free_rest_min === 'number' ? result.free_rest_min : undefined,
  );
  if (freeRestMin !== null) preview.freeRestMin = freeRestMin;
  return {
    mode, source: 'desktop_gateway', intent, model: stages.find((stage) => stage.model)?.model ?? '',
    rationale: text(result.rationale, text(result.summary, fallbackReason ? `LOCAL FALLBACK：${fallbackReason}` : '')),
    tradeoffs: strings(result.tradeoffs), stages,
    audit: { passed: auditRecord.passed !== false, revised,
      issues: auditErrors.map((item) => typeof item === 'string' ? item : text(asRecord(item).code, 'AUDIT_ISSUE')) },
    preview, clarifyQuestion: text(result.clarify_question), clarifyOptions: normalizeClarifyOptions(result.clarify_options),
    runId: text(run.id, text(result.runId)) || undefined,
    runRevision: finite(run.revision) || undefined,
    batchId: text(result.batchId) || undefined, fallbackReason: fallbackReason || undefined,
    status: text(result.status, text(run.status)) || undefined,
    elapsedMs: finite(result.elapsed_ms),
  };
}

function normalizeClarifyOptions(value: unknown): Array<{ label: string; prompt: string }> {
  return list(value).flatMap((raw) => {
    const item = asRecord(raw), label = text(item.label).slice(0, 60), prompt = text(item.prompt).slice(0, 2000);
    return label && prompt ? [{ label, prompt }] : [];
  }).slice(0, 3);
}

function startStage(listener: AgentStageListener | undefined, agent: string, label: string, engine: string): number {
  const startedAt = monotonicNow();
  listener?.({ type: 'stage_started', stage: { agent, label, engine, status: 'running', auditCodes: [] } });
  return startedAt;
}

function completeStage(
  listener: AgentStageListener | undefined,
  startedAt: number,
  agent: string,
  label: string,
  engine: string,
  status: string,
  summary: string,
  auditCodes: string[],
  model?: string,
): AgentStage {
  const stage: AgentStage = { agent, label, engine, status,
    durationMs: Math.max(0, monotonicNow() - startedAt), summary, auditCodes, ...(model ? { model } : {}) };
  listener?.({ type: 'stage_completed', stage });
  return stage;
}

function emitDesktopEvents(raw: unknown, result: UnifiedAgentResult, listener?: AgentStageListener): void {
  if (!listener) return;
  const body = asRecord(raw), eventPage = asRecord(body.events);
  const events = list(eventPage.items ?? body.events);
  let emitted = false;
  for (const rawEvent of events) {
    const event = asRecord(rawEvent), stageRaw = asRecord(event.payload);
    const agent = text(stageRaw.agent, text(event.actor));
    if (!agent) continue;
    const phase = text(event.phase);
    const stage = {
      agent, label: stageLabels[agent] ?? agent,
      engine: text(stageRaw.engine, 'unknown'), status: text(stageRaw.status, phase),
      durationMs: finite(stageRaw.duration_ms ?? stageRaw.durationMs), summary: text(stageRaw.summary),
      auditCodes: strings(stageRaw.audit_codes ?? stageRaw.auditCodes), model: text(stageRaw.model) || undefined,
    };
    if (phase === 'agent_stage_started' || phase === 'stage_started') {
      listener({ type: 'stage_started', stage: { ...stage, status: 'running' } });
      emitted = true;
    } else if (phase === 'agent_stage_completed' || phase === 'stage_completed') {
      listener({ type: 'stage_completed', stage });
      emitted = true;
    }
  }
  if (!emitted) for (const stage of result.stages) listener({ type: 'stage_completed', stage });
}

export function calculatePlannerFreeRestMin(
  gaps: Array<{ date?: string; startMin?: number; endMin?: number; start_min?: number; end_min?: number;
    usableStartMin?: number; usableEndMin?: number; usable_start_min?: number; usable_end_min?: number }>,
  existingBlocks: unknown[],
  plannedBlocks: unknown[],
  reportedFreeRestMin?: number,
): number | null {
  if (Number.isFinite(reportedFreeRestMin)) return Math.round(reportedFreeRestMin!);
  if (!gaps.length) return null;
  const intervals = [...existingBlocks, ...plannedBlocks].map((raw) => {
    const item = asRecord(raw);
    const start = finite(item.startMin ?? item.start_min ?? item.start);
    const end = finite(item.endMin ?? item.end_min ?? (typeof item.duration === 'number' ? start + item.duration : undefined));
    return { date: text(item.date), start, end, status: text(item.status, 'placed') };
  }).filter((item) => item.end > item.start && !['bumped', 'cancelled', 'done'].includes(item.status));
  let freeMinutes = 0;
  for (const gap of gaps) {
    const start = gap.usableStartMin ?? gap.usable_start_min ?? gap.startMin ?? gap.start_min;
    const end = gap.usableEndMin ?? gap.usable_end_min ?? gap.endMin ?? gap.end_min;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end! <= start!) continue;
    const ranges = intervals.filter((item) => (!item.date || !gap.date || item.date === gap.date)
      && item.start < end! && start! < item.end)
      .map((item) => [Math.max(start!, item.start), Math.min(end!, item.end)] as [number, number])
      .sort((a, b) => a[0] - b[0]);
    let occupied = 0, cursor = start!;
    for (const [rangeStart, rangeEnd] of ranges) {
      if (rangeEnd <= cursor) continue;
      occupied += rangeEnd - Math.max(cursor, rangeStart);
      cursor = rangeEnd;
    }
    freeMinutes += Math.max(0, end! - start! - occupied);
  }
  return Math.round(freeMinutes);
}

function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown, fallback = ''): string { return typeof value === 'string' ? value : fallback; }
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function strings(value: unknown): string[] { return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []; }
function finite(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) ? value : 0; }
function errorMessage(error: unknown, fallback: string): string { return error instanceof Error ? error.message : fallback; }
