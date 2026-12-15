import { applyMobilityEdges, suggestBikeRecovery, type MobilityMode } from './mobility-and-inbox.ts';
import { audit, plan } from './planner.ts';
import { buildRouteAgentTrace, type AgentTierStep, type AgentTraceReport } from './agent-orchestration.ts';
import type { ResolvedCampus } from './custom-campus.ts';
import type { CampusSnapshot, CampusTask, RoutePlan } from './types.ts';

export type SupervisorIntent = { schoolHint: string; start: string; goal: string; now: string; classTime: string; buffer: number; mobility: MobilityMode; errands: { label: string; place: string; service: number; queue: number; required: boolean }[]; unknownPlaces: string[]; reasoning: string };
export type MappedCampusGraph = { places: { name: string; kind: 'teaching' | 'dorm' | 'food' | 'parcel' | 'gate' | 'other'; aliases: string[] }[]; edges: { from: string; to: string; walkMinutes: number }[]; summary: string };
export type AgentResult<T> = { data: T; latencyMs: number; model: string };
export type DispatchDraft = { start: string; goal: string; now: string; classTime: string; buffer: number; tasks: CampusTask[] };
export async function executeMultiAgentDispatch(inputText: string, activeCampus: ResolvedCampus, currentDraft: DispatchDraft, agents: {
  supervisor: (text: string, campus: ResolvedCampus, draft: DispatchDraft) => Promise<AgentResult<SupervisorIntent>>;
  mapper: (params: { schoolName: string; promptText?: string; existingPlaces?: string[]; unknownPlaces?: string[] }) => Promise<AgentResult<MappedCampusGraph>>;
  auditor: (snapshot: CampusSnapshot, result: RoutePlan, issues: string[], recovery: ReturnType<typeof suggestBikeRecovery>) => Promise<AgentResult<{ advice: string; issues: string[] }>>;
}, onProgress?: (stage: string) => void): Promise<{ updatedCampus?: MappedCampusGraph; nextDraft: DispatchDraft & { mobility: MobilityMode; stage: 3 }; snapshot: CampusSnapshot; plan: RoutePlan; auditIssues: string[]; bikeRecovery: ReturnType<typeof suggestBikeRecovery>; trace: AgentTraceReport }> {
  const steps: AgentTierStep[] = [];
  onProgress?.('01 总控拆解…');
  const supervisor = await agents.supervisor(inputText, activeCampus, currentDraft);
  const intent = normalizeSupervisorIntent(supervisor.data, currentDraft);
  steps.push({ tier: '01', roleCode: 'SUPERVISOR', roleName: '总控编排', engine: 'llm', model: supervisor.model, latencyMs: supervisor.latencyMs, status: 'ok', summary: intent.reasoning || '已拆解出发点、目标与沿途事项。', detail: `起点 ${intent.start}，目标 ${intent.goal}，待办 ${intent.errands.length} 项。` });
  const missing = [...new Set([...(intent.unknownPlaces ?? []), intent.start, intent.goal, ...(intent.errands ?? []).map((task) => task.place)].filter((place) => place && !activeCampus.places.includes(place)))];
  let updatedCampus: MappedCampusGraph | undefined;
  let places = activeCampus.places;
  let edges = activeCampus.edges;
  if (missing.length) {
    onProgress?.('02 建图专员补全校园路网…');
    const mapped = await agents.mapper({ schoolName: activeCampus.name, existingPlaces: activeCampus.places, unknownPlaces: missing, promptText: inputText });
    updatedCampus = mapped.data;
    places = [...new Set([...places, ...mapped.data.places.map(({ name }) => name)])];
    edges = [...edges, ...mapped.data.edges.map(({ from, to, walkMinutes }) => [from, to, walkMinutes] as [string, string, number])];
    steps.push({ tier: '02', roleCode: 'MAPPER', roleName: '校园建图专员', engine: 'llm', model: mapped.model, latencyMs: mapped.latencyMs, status: 'ok', summary: mapped.data.summary, detail: `新增地点 ${mapped.data.places.length} 个，补充步行边 ${mapped.data.edges.length} 条。` });
  } else steps.push({ tier: '02', roleCode: 'MAPPER', roleName: '校园建图专员', engine: 'deterministic', status: 'ok', summary: '所有地点均已收录，无需补图。', detail: '复用了当前校区路网。' });
  const mobility = ['walk', 'bike', 'snow'].includes(intent.mobility) ? intent.mobility : 'walk';
  const errands: CampusTask[] = (intent.errands ?? []).filter((task) => places.includes(task.place)).map((task, index) => ({ id: `llm-${Date.now()}-${index}`, label: task.label, place: task.place, service: boundedMinutes(task.service, 10), queue: boundedMinutes(task.queue, 5), opens: 0, closes: 1440, priority: 1, required: Boolean(task.required) }));
  const now = parseClockText(intent.now) ?? parseClockText(currentDraft.now) ?? 0;
  const classMinute = parseClockText(intent.classTime) ?? parseClockText(currentDraft.classTime) ?? 0;
  const buffer = boundedMinutes(intent.buffer, currentDraft.buffer);
  const snapshot: CampusSnapshot = { start: places.includes(intent.start) ? intent.start : currentDraft.start, goal: places.includes(intent.goal) ? intent.goal : currentDraft.goal, now, class_time: classMinute, buffer, deadline: classMinute - buffer, edges: applyMobilityEdges(edges, mobility), base_edges: edges, tasks: errands };
  onProgress?.('02 规划师求解与骑行恢复推演…');
  const route = plan(snapshot);
  const auditIssues = [...new Set([...audit(snapshot, route), ...(route.status === 'handoff' ? [route.reason] : [])])];
  const bikeRecovery = suggestBikeRecovery(snapshot, route, mobility);
  steps.push({ tier: '02', roleCode: 'PLANNER', roleName: '路线规划师', engine: 'deterministic', status: route.status === 'ok' && !auditIssues.length ? 'ok' : 'warn', summary: route.reason, detail: '采用确定性最短路求解，并计算骑行恢复方案。' });
  onProgress?.('03 独立审计复核…');
  const audited = await agents.auditor(snapshot, route, auditIssues, bikeRecovery);
  steps.push({ tier: '03', roleCode: 'AUDITOR', roleName: '独立审计员', engine: audited.model === 'deterministic-fallback' ? 'deterministic' : 'llm', model: audited.model, latencyMs: audited.latencyMs, status: auditIssues.length ? 'blocked' : 'ok', summary: auditIssues.length ? `已拦截：${auditIssues.join('；')} ${audited.data.advice}` : audited.data.advice, detail: auditIssues.length ? `确定性硬审计拦截 ${auditIssues.length} 项。` : '确定性硬约束通过。' });
  return { updatedCampus, nextDraft: { ...currentDraft, start: snapshot.start, goal: snapshot.goal, now: formatClock(now), classTime: formatClock(classMinute), buffer, mobility, stage: 3 }, snapshot, plan: route, auditIssues, bikeRecovery, trace: buildRouteAgentTrace(steps) };
}
function boundedMinutes(value: number, fallback: number): number { return Number.isFinite(value) ? Math.max(0, Math.min(1440, Math.trunc(value))) : fallback; }
function normalizeSupervisorIntent(value: SupervisorIntent, draft: DispatchDraft): SupervisorIntent {
  const mobility = ['walk', 'bike', 'snow'].includes(value?.mobility) ? value.mobility : 'walk';
  const errands = Array.isArray(value?.errands) ? value.errands.filter((task) => task && typeof task.label === 'string' && typeof task.place === 'string').map((task) => ({ label: task.label.trim(), place: task.place.trim(), service: boundedMinutes(task.service, 10), queue: boundedMinutes(task.queue, 5), required: task.required === true })).filter((task) => task.label && task.place) : [];
  return { schoolHint: typeof value?.schoolHint === 'string' ? value.schoolHint : '', start: typeof value?.start === 'string' ? value.start.trim() : draft.start, goal: typeof value?.goal === 'string' ? value.goal.trim() : draft.goal, now: typeof value?.now === 'string' ? value.now : draft.now, classTime: typeof value?.classTime === 'string' ? value.classTime : draft.classTime, buffer: boundedMinutes(value?.buffer, draft.buffer), mobility, errands, unknownPlaces: Array.isArray(value?.unknownPlaces) ? value.unknownPlaces.filter((place): place is string => typeof place === 'string' && Boolean(place.trim())) : [], reasoning: typeof value?.reasoning === 'string' ? value.reasoning : '已完成需求拆解。' };
}
function parseClockText(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value ?? '');
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}
function formatClock(minutes: number): string { return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`; }
