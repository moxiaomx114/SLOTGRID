export type AgentTierStep = {
  tier: '01' | '02' | '03';
  roleCode: 'SUPERVISOR' | 'MAPPER' | 'ESTIMATOR' | 'SCHEDULE' | 'PLANNER' | 'AUDITOR';
  roleName: string;
  engine: 'llm' | 'deterministic';
  model?: string;
  latencyMs?: number;
  status: 'ok' | 'warn' | 'blocked';
  summary: string;
  detail: string;
};
export type AgentTraceReport = { createdAt: string; totalLatencyMs?: number; steps: AgentTierStep[]; status: AgentTierStep['status']; summary: string };

import { MEMORY_GUARDRAILS, type L3AtomicMemory, type MemoryScope } from './contracts.ts';

export function buildRouteAgentTrace(steps: AgentTierStep[], createdAt = new Date().toISOString()): AgentTraceReport {
  const status = steps.some((step) => step.status === 'blocked') ? 'blocked' : steps.some((step) => step.status === 'warn') ? 'warn' : 'ok';
  return { createdAt, steps, status, summary: steps.at(-1)?.summary ?? '尚无智能体执行记录。' };
}

type PlanningStepInput = Omit<AgentTierStep, 'tier'>;
type PlanningTraceInput = {
  supervisor: PlanningStepInput & { roleCode: 'SUPERVISOR' };
  estimatorOrMapper: PlanningStepInput & { roleCode: 'ESTIMATOR' | 'MAPPER' };
  planner: PlanningStepInput & { roleCode: 'PLANNER' };
  auditor: PlanningStepInput & { roleCode: 'AUDITOR' };
};

export function buildPlanningAgentTrace(input: PlanningTraceInput, createdAt = new Date().toISOString()): AgentTraceReport {
  return buildRouteAgentTrace([
    { ...input.supervisor, tier: '01' },
    { ...input.estimatorOrMapper, tier: '02' },
    { ...input.planner, tier: '02' },
    { ...input.auditor, tier: '03' },
  ], createdAt);
}

export function filterL3MemoriesByScope(
  memories: readonly L3AtomicMemory[], scope: MemoryScope,
): L3AtomicMemory[] {
  const filtered: L3AtomicMemory[] = [];
  let remainingChars = MEMORY_GUARDRAILS.L3_MAX_TOTAL_CHARS;
  for (const memory of memories) {
    if (memory.scope !== scope || filtered.length >= MEMORY_GUARDRAILS.L3_MAX_ITEMS || remainingChars <= 0) continue;
    const text = memory.text.slice(0, remainingChars);
    if (!text) continue;
    filtered.push({ ...memory, text });
    remainingChars -= text.length;
  }
  return filtered;
}

export function buildScheduleAgentTrace(options: { llmRan: boolean; summary?: string; model?: string; latencyMs?: number; auditSummary?: string; status?: AgentTierStep['status'] }): AgentTraceReport {
  const schedule: AgentTierStep = options.llmRan
    ? { tier: '02', roleCode: 'SCHEDULE', roleName: '课表情报员', engine: 'llm', model: options.model, latencyMs: options.latencyMs, status: 'ok', summary: options.summary ?? '已完成课表结构化解析。', detail: '课程日期仍由本机安全转换函数生成。' }
    : { tier: '02', roleCode: 'SCHEDULE', roleName: '课表整理', engine: 'deterministic', status: 'warn', summary: options.summary ?? '本次使用手动调整或本地规则。', detail: '未运行 LLM 课表解析。' };
  return buildRouteAgentTrace([schedule, { tier: '02', roleCode: 'PLANNER', roleName: '路线规划师', engine: 'deterministic', status: 'ok', summary: '已按当前校区路网整理课程地点。', detail: '地点映射与时间顺序使用本机确定性逻辑。' }, { tier: '03', roleCode: 'AUDITOR', roleName: '独立审计员', engine: 'deterministic', status: options.status ?? 'ok', summary: options.auditSummary ?? '日期与课程冲突检查已完成。', detail: '以本机日期转换和冲突检测结果为准。' }]);
}
