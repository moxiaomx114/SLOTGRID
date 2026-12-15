import * as SecureStore from 'expo-secure-store';
import type { CampusTask, CampusSnapshot, RoutePlan } from '../domain/types.ts';
import { parseNoticeText, suggestBikeRecovery, type MobilityMode } from '../domain/mobility-and-inbox.ts';
import { audit } from '../domain/planner.ts';
import { buildPeriodScheduleFromLlm, detectScheduleConflicts, normalizeLlmScheduleCourses, type DetectedPeriod, type ScheduleCourse } from '../domain/schedule-intelligence.ts';
import type { ResolvedCampus } from '../domain/custom-campus.ts';
import type { AgentTraceReport } from '../domain/agent-orchestration.ts';
import { buildRouteAgentTrace, filterL3MemoriesByScope, type AgentTierStep } from '../domain/agent-orchestration.ts';
import { assertProviderKeyOrigin, cleanBaseUrl, DEFAULT_MODEL, requestOpenAiJson, type OpenAiThinkingMode } from '../domain/openai-compatible.ts';
import { executeMultiAgentDispatch, type MappedCampusGraph, type SupervisorIntent } from '../domain/multi-agent-dispatch.ts';
import { mergeEstimatorResult, type EventEstimatorResponse } from '../domain/estimator-merge.ts';
import { autoScheduleEventsAntiBurnout, estimateEventLocally, isValidDeadline, localTimeAnchor, negotiateLazyTurn, redactEventCredentials, calibrateEstimationMinutes, validateNegotiationIntent, type NegotiationIntent, type EstimatedEvent, type NegotiationInput, type NegotiationResult } from '../domain/planner-v2.ts';
import type { CampusProfileV2, CredentialKind, EventCategory, EventPriority, L1NegotiationTurn, L3AtomicMemory, UnifiedEvent } from '../domain/contracts.ts';
import { validatePeriodScheduleAgentOutput, type RecognizedPeriodSchedule } from '../domain/period-schedule-text.ts';

export { parsePeriodScheduleTextLocal } from '../domain/period-schedule-text.ts';
export { mergeEstimatorResult, type EventEstimatorResponse };

const KEY_NAME = 'mobile.deepseek.api-key';
const CONFIG_NAME = 'llm_provider_config';
export type LlmProviderConfig = { baseUrl: string; model: string; hasApiKey: boolean };
export type LlmProviderConfigInput = { apiKey?: string; baseUrl: string; model: string };
export type LlmCallResult<T> = { data: T; latencyMs: number; model: string };
const DEFAULT_BASE_URL = 'https://api.deepseek.com/chat/completions';

function cleanApiKey(value: string): string {
  return value.trim().replace(/^Bearer\s+/i, '').trim();
}
let providerWrite: Promise<void> = Promise.resolve();

async function readStoredProvider() {
  const [stored, rawKey] = await Promise.all([SecureStore.getItemAsync(CONFIG_NAME), SecureStore.getItemAsync(KEY_NAME)]);
  let config: Partial<LlmProviderConfig> = {};
  try { config = stored ? JSON.parse(stored) ?? {} : {}; } catch { /* Recover legacy settings. */ }
  const rawBaseUrl = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';
  const apiKey = rawKey ? cleanApiKey(rawKey) : '';
  return { rawBaseUrl, model: typeof config.model === 'string' && config.model.trim() || DEFAULT_MODEL, apiKey };
}

export async function loadLlmProviderConfig(): Promise<LlmProviderConfig> {
  await providerWrite;
  const { rawBaseUrl, model, apiKey } = await readStoredProvider();
  let baseUrl = rawBaseUrl || DEFAULT_BASE_URL;
  try { baseUrl = cleanBaseUrl(baseUrl) ?? baseUrl; } catch { /* Show legacy URL so the user can repair it. */ }
  return { baseUrl, model, hasApiKey: Boolean(apiKey) };
}

export function saveLlmProviderConfig(input: LlmProviderConfigInput): Promise<void> {
  const saved = providerWrite.then(async () => {
    const baseUrl = cleanBaseUrl(input.baseUrl);
    const model = input.model.trim();
    if (!baseUrl) throw new Error('请输入有效的 OpenAI 兼容接口地址。');
    if (!model) throw new Error('请输入模型名称。');
    const old = await readStoredProvider();
    const nextKey = input.apiKey === undefined ? undefined : cleanApiKey(input.apiKey);
    const oldBaseUrl = old.rawBaseUrl || DEFAULT_BASE_URL;
    assertProviderKeyOrigin(oldBaseUrl.includes('://') ? oldBaseUrl : 'https://' + oldBaseUrl, baseUrl, old.apiKey, nextKey);
    // Clear the old key before changing endpoints. A storage failure leaves no key linked to the wrong host.
    if (nextKey !== undefined) await SecureStore.deleteItemAsync(KEY_NAME);
    await SecureStore.setItemAsync(CONFIG_NAME, JSON.stringify({ baseUrl, model }));
    if (nextKey) await SecureStore.setItemAsync(KEY_NAME, nextKey);
  });
  providerWrite = saved.catch(() => undefined);
  return saved;
}

export function saveMobileLlmKey(key: string): Promise<void> {
  const saved = providerWrite.then(async () => {
    const trimmed = cleanApiKey(key);
    if (!trimmed) throw new Error('请输入 API Key。');
    await SecureStore.setItemAsync(KEY_NAME, trimmed);
  });
  providerWrite = saved.catch(() => undefined);
  return saved;
}

export function clearMobileLlmKey(): Promise<void> {
  const cleared = providerWrite.then(() => SecureStore.deleteItemAsync(KEY_NAME));
  providerWrite = cleared.catch(() => undefined);
  return cleared;
}

export async function hasMobileLlmKey(): Promise<boolean> { return (await loadLlmProviderConfig()).hasApiKey; }

type LlmCallOptions = { timeoutMs?: number; signal?: AbortSignal; thinkingMode?: OpenAiThinkingMode; jsonMode?: boolean };

export async function callLlmJson<T>(systemPrompt: string, userPrompt: string, options: LlmCallOptions = {}): Promise<LlmCallResult<T>> {
  return callLlmJsonWithSignal<T>(systemPrompt, userPrompt, options);
}

async function callLlmJsonWithSignal<T>(
  systemPrompt: string,
  userPrompt: string,
  options: LlmCallOptions = {},
): Promise<LlmCallResult<T>> {
  // Queue the credential snapshot alongside writes so the endpoint and key always come from one configuration.
  const snapshot = providerWrite.then(readStoredProvider);
  providerWrite = snapshot.then(() => undefined, () => undefined);
  const { rawBaseUrl, model, apiKey } = await snapshot;
  return requestOpenAiJson<T>({ baseUrl: rawBaseUrl || DEFAULT_BASE_URL, model, apiKey,
    systemPrompt, userPrompt, timeoutMs: options.timeoutMs ?? 25_000, signal: options.signal, retryTransient: true,
    thinkingMode: options.thinkingMode, jsonMode: options.jsonMode });
}

export async function testLlmConnection(): Promise<{ ok: boolean; latencyMs: number; model: string; message: string }> {
  const startedAt = Date.now();
  try {
    const result = await callLlmJson<{ ok?: boolean }>('你是连接测试助手。只输出 JSON：{"ok":true}', '返回 JSON 对象 {"ok":true}',
      { timeoutMs: 15_000, thinkingMode: 'disabled' });
    return { ok: result.data.ok === true, latencyMs: result.latencyMs, model: result.model, message: result.data.ok === true ? '模型连接正常。' : '模型已响应，但返回格式不符合探测要求。' };
  } catch (error) {
    const config = await loadLlmProviderConfig();
    return { ok: false, latencyMs: Date.now() - startedAt, model: config.model, message: error instanceof Error ? error.message : '模型连接失败。' };
  }
}

export async function runSupervisorAgent(inputText: string, activeCampus: Pick<ResolvedCampus, 'name' | 'places'>, currentDraft: { start: string; goal: string; now: string; classTime: string; buffer: number; tasks: CampusTask[] }, signal?: AbortSignal): Promise<LlmCallResult<SupervisorIntent>> {
  return callLlmJsonWithSignal<SupervisorIntent>(`你是课间顺行 Tier 1 总控编排智能体。将任意高校学生的一句话需求严格拆解为 JSON，字段必须为 schoolHint,start,goal,now,classTime,buffer,mobility,errands,unknownPlaces,reasoning。mobility 只能是 walk、bike、snow。地点应保留原文具体名称。未提供时间时沿用上下文当前时间和上课时间。errands 中 service 与 queue 为分钟数，required 为布尔值。unknownPlaces 仅列当前校区路网未收录的地点。不得编造已知校区信息。只返回 JSON。`, JSON.stringify({ inputText, campus: activeCampus, currentDraft }), { signal });
}
export async function runCampusMapperAgent(
  params: {
    schoolName: string;
    promptText?: string;
    existingPlaces?: string[];
    unknownPlaces?: string[];
    strictWhitelist?: boolean;
    l3Memories?: readonly L3AtomicMemory[];
  },
  signal?: AbortSignal,
): Promise<LlmCallResult<MappedCampusGraph>> {
  const systemPrompt = params.strictWhitelist && params.unknownPlaces?.length
    ? '你是 Tier 2A 校园建图专员（严格白名单模式）。你只能为 unknownPlaces 中明确列出的建筑生成节点并接入现有路网，严禁擅自添加 unknownPlaces 之外的任何其它教学楼、宿舍、食堂或设施。输出 JSON，包含 places 数组（name,kind,aliases，其中 name 必须优先使用 unknownPlaces 原名，若使用全称则把原名放入 aliases）、edges 数组（from,to,walkMinutes 正整数，只连接 places 与 existingPlaces 中的建筑并尽量使新节点连通）和 summary。kind 只能是 teaching,dorm,food,parcel,gate,other。只返回 JSON。'
    : '你是 Tier 2A 校园建图专员。为指定高校/校区生成或增量补全校园步行路网。完整输出 JSON，包含 places 数组（name,kind,aliases）、edges 数组（from,to,walkMinutes 正整数）和 summary。只连接列表中地点，尽量使图连通。kind 只能 teaching,dorm,food,parcel,gate,other。增量时保留既有节点并将新地点接入路网。步行时间应为合理估计，并说明用户可微调。只返回 JSON。';
  const l3Memories = filterL3MemoriesByScope(params.l3Memories ?? [], 'MAPPER');
  const roomRule = ' 凡 l3Memories 已指明属于某既有楼宇的教室、实验室或机房，即使出现在 unknownPlaces 中也绝不可单独建楼。将教室名归入既有楼宇的 aliases，路段端点使用所属楼宇名。';
  return callLlmJsonWithSignal<MappedCampusGraph>(systemPrompt + roomRule, JSON.stringify({ ...params, l3Memories }),
    { signal, thinkingMode: 'default', jsonMode: true });
}
export type LlmScheduleResult = {
  detectedPeriods?: DetectedPeriod[];
  periodCount?: number;
  sourceCourseCount?: number;
  courses: {
    title: string;
    teacher?: string;
    weekdays: number[];
    weeksText: string;
    startPeriod?: number;
    endPeriod?: number;
    startTime: string;
    endTime: string;
    timeSource?: 'source' | 'periodSchedule';
    building: string;
    room?: string;
    delivery: 'online' | 'offline';
  }[];
  discoveredBuildings: string[];
  summary: string;
};
function formatMinuteClock(minutes: number): string {
  const safe = Math.max(0, Math.min(1439, Math.trunc(minutes)));
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
}
export async function runScheduleAgentWithLlm(
  rawText: string,
  termStart: string,
  activeCampus: { name: string; places: string[] },
  periods?: [number, number][],
  l3Memories?: readonly L3AtomicMemory[],
): Promise<LlmCallResult<{ courses: ScheduleCourse[]; discoveredBuildings: string[]; summary: string; conflicts: ScheduleCourse[][]; detectedPeriods: DetectedPeriod[]; periodCount: number; sourceCourseCount: number; rawCourses: LlmScheduleResult['courses'] }>> {
  const periodSchedule = (periods ?? []).map(([start, end], index) => ({
    period: index + 1,
    startTime: formatMinuteClock(start),
    endTime: formatMinuteClock(end),
  }));
  const response = await callLlmJson<LlmScheduleResult>(
    '你是高校课表解析智能体。解析原始文本、表格、通知。仅输出 JSON，包含 detectedPeriods（{period,startTime,endTime}[]）、periodCount、sourceCourseCount、courses、discoveredBuildings、summary。courses 每项含 title、teacher、weekdays（周一=1）、weeksText、startPeriod、endPeriod、startTime、endTime、building、room、delivery、timeSource。若原文含每日作息表或课程实际钟点，忠实提取原文时间并将来源标为 source，且将完整节次时间表放入 detectedPeriods。仅原文没有钟点时，才按所给 periodSchedule 推算，并标记 timeSource=periodSchedule。课程的 startTime/endTime 不得用默认作息覆盖原文。推断原文每日节次数填 periodCount，逐条统计课程填 sourceCourseCount，严禁漏课，courses 条数须与原文课程条目数一致。节次号、周次、楼宇、完整教室号均保留，不得自行计算日期。纯教室、实验室和机房号（如 403实验室、205机房）不能作为独立楼宇放进 discoveredBuildings。根据 campus.places 与 l3Memories 将所属楼宇写入 building，完整教室号写入 room。楼宇无法确认时保留 room 并将 building 留空。',
    JSON.stringify({ rawText, termStart, campus: activeCampus, periodSchedule, l3Memories: filterL3MemoriesByScope(l3Memories ?? [], 'MAPPER') }),
    { timeoutMs: 90_000, thinkingMode: 'default', jsonMode: true },
  );
  const detectedSchedule = buildPeriodScheduleFromLlm(response.data.detectedPeriods, response.data.periodCount, periods, response.data.courses);
  const rawCourses = Array.isArray(response.data.courses) ? response.data.courses : [];
  // Keep room-only classes available for manual binding even when the model leaves the building blank.
  const coursesWithLocation = rawCourses.map((course) => {
    if (!course || typeof course !== 'object' || (typeof course.building === 'string' && course.building.trim())) return course;
    const place = course.delivery === 'online' ? '线上课堂' : typeof course.room === 'string' ? course.room.trim() : '';
    return { ...course, building: place || '校园教室' };
  });
  const courses = normalizeLlmScheduleCourses(coursesWithLocation, termStart, periods, detectedSchedule.detectedFromSource ? detectedSchedule.periods : undefined);
  const discovered = Array.isArray(response.data.discoveredBuildings) ? response.data.discoveredBuildings : [];
  const filteredDiscovered = discovered
    .filter((name) => typeof name === 'string')
    .map((name) => name.trim())
    .filter((name) => Boolean(name) && !/线上|网课|在线|腾讯会议|钉钉|\bonline\b/i.test(name));
  return { ...response, data: {
    courses,
    discoveredBuildings: [...new Set(filteredDiscovered)],
    summary: typeof response.data.summary === 'string' ? response.data.summary : '课表解析已完成。',
    conflicts: detectScheduleConflicts(courses),
    detectedPeriods: Array.isArray(response.data.detectedPeriods) ? response.data.detectedPeriods : [],
    periodCount: Number.isInteger(response.data.periodCount) ? response.data.periodCount! : 0,
    sourceCourseCount: Number.isInteger(response.data.sourceCourseCount) ? response.data.sourceCourseCount! : rawCourses.length,
    rawCourses,
  } };
}

export async function runPeriodScheduleAgentWithLlm(
  rawText: string,
  campusName: string,
): Promise<LlmCallResult<RecognizedPeriodSchedule>> {
  if (!rawText.trim()) throw new Error('请粘贴学校官网或教务处发布的作息时间表。');
  const response = await callLlmJson<unknown>(
    '你是高校作息时间表解析器。只解析原文明确给出的每节课起止时间和冬令时偏移。严格返回 JSON 对象，包含 name、periods、morningCount、afternoonCount、eveningCount、winterOffsetMin、summary。periods 必须是逐节数组，每项包含 period、startTime、endTime，时间使用 24 小时 HH:MM。忽略午休、课间和其他非上课时间段，不推测缺失节次，不要把首节时间转换成课间。没有明确冬令时说明时 winterOffsetMin 为 0。',
    JSON.stringify({ campusName, rawText }),
    { timeoutMs: 45_000 },
  );
  return {
    ...response,
    data: validatePeriodScheduleAgentOutput(response.data, campusName),
  };
}
export async function runAuditorAdviceAgent(snapshot: CampusSnapshot, result: RoutePlan, auditIssues: string[], bikeRecovery: ReturnType<typeof suggestBikeRecovery>, signal?: AbortSignal): Promise<LlmCallResult<{ advice: string; issues: string[] }>> {
  const deterministicIssues = [...new Set([...audit(snapshot, result), ...auditIssues])];
  try {
    const response = await callLlmJsonWithSignal<{ advice: string; issues?: string[] }>('你是 Tier 3 独立审计顾问。根据确定性审计结果和行程摘要，给学生一段精准、克制的中文复核建议。不能推翻确定性审计，存在硬错误时明确说明已拦截。只输出 JSON，字段 advice、issues。', JSON.stringify({ snapshot, result, auditIssues: deterministicIssues, bikeRecovery }), { signal });
    return { ...response, data: { advice: response.data.advice, issues: deterministicIssues } };
  } catch (error) {
    return { data: { advice: deterministicIssues.length ? `行程已拦截：${deterministicIssues.join('；')}` : result.reason, issues: deterministicIssues }, latencyMs: 0, model: error instanceof Error ? 'deterministic-fallback' : 'deterministic-fallback' };
  }
}

export async function orchestrateMultiAgentDispatch(inputText: string, activeCampus: ResolvedCampus, currentDraft: { start: string; goal: string; now: string; classTime: string; buffer: number; tasks: CampusTask[] }, onProgress?: (stage: string) => void, signal?: AbortSignal) {
  return executeMultiAgentDispatch(inputText, activeCampus, currentDraft, {
    supervisor: (text, campus, draft) => runSupervisorAgent(text, campus, draft, signal),
    mapper: (params) => runCampusMapperAgent(params, signal),
    auditor: (snapshot, result, issues, recovery) => runAuditorAdviceAgent(snapshot, result, issues, recovery, signal),
  }, onProgress);
}

export async function interpretIntentWithMobileLlm(text: string, places: string[]): Promise<{ task: CampusTask; source: 'llm' | 'offline' }> {
  try {
    const result = await callLlmJson<{ label: string; place: string; service: number; queue: number }>('从口语中识别校园待办，只输出 JSON，字段 label, place, service, queue。地点必须从给定列表选择。', JSON.stringify({ text, places }));
    const place = places.find((candidate) => candidate === result.data.place) ?? places.find((candidate) => text.includes(candidate));
    if (result.data.label && place) return { task: makeTask(result.data.label, place, result.data.service, result.data.queue), source: 'llm' };
  } catch { /* Existing callers retain deterministic fallback behavior. */ }
  const place = places.find((candidate) => text.includes(candidate)) ?? places.find((candidate) => /菜鸟|驿站|食堂|文印/.test(candidate)) ?? places[0] ?? '待补充地点';
  const label = /取快递|拿快递|取件/.test(text) ? '取快递' : /打印|复印/.test(text) ? '打印材料' : /吃饭|午饭/.test(text) ? '吃饭' : text.trim().slice(0, 24) || '新待办';
  return { task: makeTask(label, place, 10, 5), source: 'offline' };
}
function makeTask(label: string, place: string, service: number, queue: number): CampusTask { return { id: `mobile-${Date.now()}`, label, place, service: boundedMinutes(service, 10), queue: boundedMinutes(queue, 5), opens: 0, closes: 1440, priority: 1, required: false }; }
function boundedMinutes(value: number, fallback: number): number { return Number.isFinite(value) ? Math.max(0, Math.min(1440, Math.trunc(value))) : fallback; }
export async function parseNoticeWithMobileLlm(text: string, knownPlaces: string[]) {
  try {
    const response = await callLlmJson<{ code: string; place?: string }>('从通知中提取取件码，只输出 JSON，字段 code, place。', JSON.stringify({ text, knownPlaces }));
    const place = knownPlaces.find((candidate) => candidate === response.data.place);
    if (response.data.code) return { ...parseNoticeText(text, knownPlaces), code: response.data.code, place: place ?? parseNoticeText(text, knownPlaces).place };
  } catch { /* Fall back to the offline notice parser. */ }
  return parseNoticeText(text, knownPlaces);
}

export type EventEstimatorResult = {
  event: EstimatedEvent;
  tags: string[];
  engine: 'llm' | 'deterministic';
  model: string;
  latencyMs: number;
};

export async function runEventEstimatorWithMobileLlm(
  rawText: string,
  campus: string | CampusProfileV2,
  l3Memories: readonly L3AtomicMemory[],
  signal?: AbortSignal,
): Promise<EventEstimatorResult> {
  const startedAt = Date.now();
  const now = new Date();
  const localEvent = estimateEventLocally(rawText, campus, now, l3Memories);
  const redacted = redactEventCredentials(rawText);
  const deterministicResult = (): EventEstimatorResult => ({ event: localEvent, tags: localEvent.tags,
    engine: 'deterministic', model: 'deterministic-local', latencyMs: Date.now() - startedAt });
  if (signal?.aborted) return deterministicResult();
  const estimatorMemories = filterL3MemoriesByScope(l3Memories, 'ESTIMATOR');
  try {
    const campusContext = typeof campus === 'string' ? { name: campus, nodes: [] }
      : { name: campus.name, nodes: campus.nodes.map(({ id, name, code, aliases }) => ({ id, name, code, aliases })) };
    const response = await callLlmJsonWithSignal<EventEstimatorResponse>(
      '你是 02C ESTIMATOR 事件解析器。将口语转换为结构化事件字段，只返回 JSON。以 timeAnchor 为准，deadlineIso 用本地 ISO 日期时间，固定时段用 0–1440 的整数分钟。凭证已在本机处理，请勿生成凭证。category 只能是 cycle,ddl,fixed,habit,errand。priority 只能是 HIGH,MID,LOW。地点从提供的节点中匹配，无法匹配时保留地点名并将 nodeId 留空。时间与截止信息不确定时返回 null。tags 返回简短语义标签。',
      JSON.stringify({ rawText: redacted.text, timeAnchor: localTimeAnchor(now), campus: campusContext,
        l3Memories: estimatorMemories.filter((item) => !item.topicKey.startsWith("focus_duration_")).map((item) => ({ ...item, text: redactEventCredentials(item.text).text })) }),
      { signal, thinkingMode: 'disabled' },
    );
    if (signal?.aborted) return deterministicResult();
    const event = mergeEstimatorResult(response.data, localEvent, campus, l3Memories);
    return { event, tags: event.tags, engine: 'llm', model: response.model, latencyMs: response.latencyMs };
  } catch {
    return deterministicResult();
  }
}

export type MobileNegotiationIntentPayload = {
  action: NegotiationIntent['action'];
  targetEventIds?: string[] | null;
  targetDate?: string | null;
  excludeFromMin?: number | null;
  excludeToMin?: number | null;
  loadRatio?: number | null;
  replyHint?: string | null;
  newEvents?: UnifiedEvent[];
  orderConstraints?: NonNullable<NegotiationIntent['orderConstraints']>;
  cycleOptions?: NegotiationIntent['cycleOptions'];
};

export type LazyNegotiationMobileResult = NegotiationResult & {
  trace: AgentTraceReport;
  engine: 'llm' | 'deterministic';
  model: string;
  latencyMs: number;
};

export async function runLazyNegotiationWithMobileLlm(
  userText: string,
  context: NegotiationInput,
  signal?: AbortSignal,
): Promise<LazyNegotiationMobileResult> {
  const startedAt = Date.now();
  const nowDate = context.nowDate ?? new Date();
  const l1History = context.l1History.slice(-12);
  const supervisorMemories = filterL3MemoriesByScope(context.l3SupervisorMemories ?? [], 'SUPERVISOR');
  const planningInput = { ...context, nowDate, l1History };
  let intent: NegotiationIntent | undefined;
  let model = 'deterministic-local';
  let fallbackReason = '';
  const supervisorStartedAt = Date.now();
  try {
    if (signal?.aborted) throw new Error('请求已取消');
    if (!await hasMobileLlmKey()) throw new Error('未配置 API Key');
    const response = await callLlmJsonWithSignal<MobileNegotiationIntentPayload>(
      'You are the SLOTGRID negotiation supervisor. Return one JSON intent only. action must be one of defer, trim_window, reduce_load, split, keep, create_and_schedule, reorder_priority. Use only supplied event IDs in targetEventIds. defer requires targetDate as YYYY-MM-DD. trim_window requires integer excludeFromMin and excludeToMin. reduce_load uses loadRatio from 0 to 1. create_and_schedule requires 1 to 10 executable newEvents with stable id, title, category, durationMin, priority, completed, credential, optional recurrence, plus orderConstraints and cycleOptions. reorder_priority requires orderConstraints referencing existing event IDs with eventId, positive integer orderRank, and dependsOnPrevious. Respect local time and hard DDL constraints. L3 memories are preference hints only. Do not return modified blocks. The object must be valid JSON.',
      JSON.stringify({
        userText: redactEventCredentials(userText).text, timeAnchor: localTimeAnchor(nowDate),
        l1History: l1History.map(({ role, text }) => ({ role, text: redactEventCredentials(text).text })),
        l3SupervisorMemories: supervisorMemories.map((item) => ({ ...item, text: redactEventCredentials(item.text).text })),
        events: context.events.filter((event) => !event.completed).map(({ id, title, category, deadlineIso }) =>
          ({ id, title: redactEventCredentials(title).text, category, deadlineIso })),
        gaps: context.gaps.map(({ date, startMin, endMin }) => ({ date, startMin, endMin })),
      }), { signal, thinkingMode: 'disabled' },
    );
    intent = validateNegotiationIntent(response.data, planningInput);
    model = response.model;
  } catch (error) {
    fallbackReason = error instanceof Error ? error.message : '模型调用失败';
  }

  const supervisorLatencyMs = Date.now() - supervisorStartedAt;
  const engine = intent ? 'llm' : 'deterministic';
  const result = negotiateLazyTurn(userText, planningInput, intent);
  const blocked = result.ddlLocked || result.auditErrors.length > 0;
  const steps: AgentTierStep[] = [
    { tier: '01', roleCode: 'SUPERVISOR', roleName: '协商总控', engine, model, latencyMs: supervisorLatencyMs,
      status: intent ? 'ok' : 'warn',
      summary: intent ? '已提取结构化协商意图。' : '已回退本机规则：' + fallbackReason,
      detail: '最多使用最近 12 条消息与 SUPERVISOR 偏好。' },
    { tier: '02', roleCode: 'PLANNER', roleName: '本机防卷规划', engine: 'deterministic', status: 'ok',
      latencyMs: result.planningLatencyMs, summary: result.diffSummary, detail: '本机生成跨日、拆块与减负调整。' },
    { tier: '03', roleCode: 'AUDITOR', roleName: '独立审计员', engine: 'deterministic', status: blocked ? 'blocked' : 'ok',
      latencyMs: result.auditLatencyMs, summary: result.auditErrors[0] ?? (result.ddlLocked ? 'DDL LOCK 已生效。' : '硬约束校验通过。'),
      detail: '使用零记忆输入校验实际积木结束时间、受保护时段与重叠。' },
  ];
  const latencyMs = Date.now() - startedAt;
  const trace = { ...buildRouteAgentTrace(steps), totalLatencyMs: latencyMs };
  return { ...result, trace, engine, model, latencyMs };
}
