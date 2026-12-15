import { router, useFocusEffect } from 'expo-router';
import * as Crypto from 'expo-crypto';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  callLlmJson,
  orchestrateMultiAgentDispatch,
  runEventEstimatorWithMobileLlm,
  runLazyNegotiationWithMobileLlm,
} from '@/src/data/mobile-llm';
import {
  buildPlanningAgentTrace,
  type AgentTierStep,
  type AgentTraceReport,
} from '@/src/domain/agent-orchestration';
import { computeShortestPathV2 } from '@/src/domain/campus-v2';
import { clonePresetToCustomCampus, mergeMappedPlacesAndEdges } from '@/src/domain/custom-campus';
import type { CampusPresetId } from '@/src/domain/campus-presets';
import {
  MEMORY_GUARDRAILS,
  PRESSURE_FILL_RATIO,
  type CredentialKind,
  type EventCategory,
  type EventPriority,
  type L1NegotiationTurn,
  type PressureLevel,
  type ScheduledBlock,
  type UnifiedEvent,
} from '@/src/domain/contracts';
import { autoScheduleEventsAntiBurnout, auditScheduleAndNegotiation, type NegotiationInput, type PlannerGap, type ScheduleResult } from '@/src/domain/planner-v2';
import { suggestBikeRecovery } from '@/src/domain/mobility-and-inbox';
import { audit, plan, routeMetrics } from '@/src/domain/planner';
import { buildTimeline } from '@/src/domain/timeline';
import { computeDayGapsV2 } from '@/src/domain/slots-v2';
import { formatClock, parseClock } from '@/src/domain/time';
import type { CampusTask } from '@/src/domain/types';
import { createStudyTaskId } from '@/src/data/study-task-sync';
import { createSnapshot, useAppState, useThemeTokens } from '@/src/state/app-state';
import { Card, ChoicePill, LabeledInput, PrimaryButton, SectionHeading } from '@/src/ui/primitives';
import { AgentTracePanel, AppCommandHeader, CollapsibleDrawer, HatchBar } from '@/src/ui/endfield-primitives';
import { CampusTopologyCanvas } from '@/src/ui/campus-topology';
import { ScreenEntrance } from '@/src/ui/motion';
import type { ThemeTokens } from '@/src/ui/theme';

const EVENT_CATEGORIES: { id: EventCategory; label: string; rail: string }[] = [
  { id: 'cycle', label: '周期任务', rail: '#42B59D' },
  { id: 'ddl', label: '硬DDL', rail: '#F16D4C' },
  { id: 'fixed', label: '固定预约', rail: '#7698F5' },
  { id: 'habit', label: '习惯打卡', rail: '#DDAF43' },
  { id: 'errand', label: '顺路碎片', rail: '#A57AD0' },
];
const EVENT_FILTERS: { id: EventCategory | 'all'; label: string }[] = [
  { id: 'all', label: '全部' }, ...EVENT_CATEGORIES.map(({ id, label }) => ({ id, label })),
];
const PRESSURE_OPTIONS: { id: PressureLevel; label: string; ratio: string }[] = [
  { id: 'relaxed', label: '松弛', ratio: '50%' },
  { id: 'balanced', label: '均衡', ratio: '65%' },
  { id: 'sprint', label: '冲刺', ratio: '85%' },
];
const ESTIMATOR_EXAMPLE = '今晚完成高数真题 60 分钟，在图书馆';
const QUICK_LAZY_PHRASES = ['今天好累少排一半', '下午不想动', '写实验报告60分再去取快递', '每天背单词30分'];

type EventFilter = EventCategory | 'all';
type ScheduleDraft = { date: string; result: ScheduleResult; baseBlocks: ScheduledBlock[] };

export default function ArrangeScreen() {
  const state = useAppState();
  const {
    draft, updateDraft, addTask, confirmTrip, activeCampus, mergeCampusPatch, saveCustomCampus,
    selectCampus, setLastAgentTrace, mobility, setMobility, prefillDraft, setPrefillDraft,
    planEntryMode, setPlanEntryMode, eventsV2, upsertEventV2, deleteEventV2,
    setEventCompletedV2, scheduledBlocks, replaceScheduledBlocksForDateV2,
    bumpBlocksForEmergencyV2, activeCampusV2, activeMobilityProfile, mobilityProfiles,
    selectMobilityProfile, courseCatalog, dayOverrides, prefsV2, restRules, updateRestRules,
    l3Memories, customPhrases, addCustomPhrase, removeCustomPhrase,
  } = state;
  const theme = useThemeTokens();
  const styles = makeStyles(theme);
  const campusPlaces = activeCampus.places;
  const estimatorController = useRef<AbortController | null>(null);
  const auditController = useRef<AbortController | null>(null);
  const negotiationController = useRef<AbortController | null>(null);
  const routeController = useRef<AbortController | null>(null);

  const [message, setMessage] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newPlace, setNewPlace] = useState(campusPlaces[1] ?? campusPlaces[0] ?? '');
  const [newService, setNewService] = useState('10');
  const [newQueue, setNewQueue] = useState('5');
  const [intentText, setIntentText] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiStatus, setAiStatus] = useState('');
  const [aiDispatch, setAiDispatch] = useState<Awaited<ReturnType<typeof orchestrateMultiAgentDispatch>> | null>(null);
  const [agentTrace, setAgentTrace] = useState<AgentTraceReport | null>(null);
  const [eventText, setEventText] = useState('');
  const [estimating, setEstimating] = useState(false);
  const [estimateDraft, setEstimateDraft] = useState<{ event: UnifiedEvent; tags: string[] } | null>(null);
  const [eventFilter, setEventFilter] = useState<EventFilter>('all');
  const [manualOpen, setManualOpen] = useState(false);
  const [manualTitle, setManualTitle] = useState('');
  const [manualCategory, setManualCategory] = useState<EventCategory>('cycle');
  const [manualDuration, setManualDuration] = useState('30');
  const [manualPriority, setManualPriority] = useState<EventPriority>('MID');
  const [manualNodeId, setManualNodeId] = useState('');
  const [credentialKind, setCredentialKind] = useState<CredentialKind>('plain');
  const [credentialCode, setCredentialCode] = useState('');
  const [credentialNote, setCredentialNote] = useState('');
  const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraft | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [auditSummary, setAuditSummary] = useState('');
  const [l1History, setL1History] = useState<L1NegotiationTurn[]>([]);
  const [negotiationInput, setNegotiationInput] = useState('');
  const [negotiating, setNegotiating] = useState(false);
  const [negotiationDraft, setNegotiationDraft] = useState<Awaited<ReturnType<typeof runLazyNegotiationWithMobileLlm>> | null>(null);
  const [newPhrase, setNewPhrase] = useState('');
  const [emergencyOpen, setEmergencyOpen] = useState(false);
  const [emergencyTitle, setEmergencyTitle] = useState('突发紧急事项');
  const [emergencyStart, setEmergencyStart] = useState('16:00');
  const [emergencyEnd, setEmergencyEnd] = useState('16:30');

  useFocusEffect(useCallback(() => {
    setL1History([]);
    setNegotiationDraft(null);
    return () => negotiationController.current?.abort();
  }, []));

  useEffect(() => {
    if (!prefillDraft) return;
    void setPlanEntryMode('route').catch(() => undefined);
    updateDraft({ ...prefillDraft, stage: 1, ...(prefillDraft.task
      ? { tasks: [...draft.tasks, prefillDraft.task], selectedTaskIds: [...draft.selectedTaskIds, prefillDraft.task.id] }
      : {}) });
    setPrefillDraft(null);
  }, [draft.selectedTaskIds, draft.tasks, prefillDraft, setPlanEntryMode, setPrefillDraft, updateDraft]);

  const today = useMemo(() => localDateOffset(0), []);
  const plannerGaps = useMemo(() => buildPlannerGaps({ courseCatalog, dayOverrides, activeCampusV2,
    activeMobilityProfile, restRules, bufferMin: draft.buffer, minimumGap: prefsV2.minGapThresholdMin, days: 8 }),
  [courseCatalog, dayOverrides, activeCampusV2, activeMobilityProfile, restRules, draft.buffer, prefsV2.minGapThresholdMin]);
  const todayGaps = useMemo(() => plannerGaps.filter((gap) => gap.date === today), [plannerGaps, today]);
  const todayBlocks = useMemo(() => scheduledBlocks.filter((block) => block.date === today), [scheduledBlocks, today]);
  const bumpedBlocks = todayBlocks.filter((block) => block.status === 'bumped');

  const setStage = (stage: 1 | 2 | 3) => {
    updateDraft({ stage });
    setMessage('');
  };
  const changeMode = (mode: 'events' | 'route') => {
    if (mode === 'route') {
      negotiationController.current?.abort();
      setNegotiationDraft(null);
      setL1History([]);
      setNegotiationInput('');
    }
    void setPlanEntryMode(mode).catch((error) => setMessage(error instanceof Error ? error.message : '切换规划模式失败。'));
  };

  const activeBlocksForToday = todayBlocks.filter((block) => block.status !== 'bumped');
  const placedEventIdsToday = new Set(activeBlocksForToday.map((block) => block.eventId));
  const scheduledEventIdsToday = new Set(todayBlocks.map((block) => block.eventId));

  const parseEvent = async () => {
    if (estimating) {
      estimatorController.current?.abort();
      return;
    }
    const text = eventText.trim();
    if (!text) { setMessage('先写一句要安排的事。'); return; }
    const controller = new AbortController();
    estimatorController.current = controller;
    setEstimating(true);
    setMessage('');
    try {
      const result = await runEventEstimatorWithMobileLlm(text, activeCampusV2, l3Memories, controller.signal);
      if (controller.signal.aborted) return;
      const { tags, ...event } = result.event;
      setEstimateDraft({ event, tags });
      setMessage(result.engine === 'llm' ? `02C ESTIMATOR · ${result.model} · ${result.latencyMs}ms` : '本机规则已完成拆条，可以继续修改。');
    } finally {
      if (estimatorController.current === controller) estimatorController.current = null;
      setEstimating(false);
    }
  };

  const addEstimatedEvent = async () => {
    if (!estimateDraft) return;
    await upsertEventV2({ ...estimateDraft.event, updatedAt: new Date().toISOString() });
    setEstimateDraft(null);
    setEventText('');
    setMessage('事件已加入待排事件池。');
  };

  const addManualEvent = async () => {
    const durationMin = Number(manualDuration);
    if (!manualTitle.trim() || !Number.isInteger(durationMin) || durationMin < 5 || durationMin > 480) {
      setMessage('请填写事件名称，并将时长设为 5–480 分钟。');
      return;
    }
    const node = activeCampusV2.nodes.find((item) => item.id === manualNodeId);
    const now = new Date().toISOString();
    const event: UnifiedEvent = {
      id: Crypto.randomUUID(), title: manualTitle.trim(), category: manualCategory, durationMin,
      priority: manualPriority, nodeId: node?.id ?? null, placeName: node?.name ?? '', deadlineText: null,
      deadlineIso: null, fixedStartMin: null, fixedEndMin: null,
      credential: { kind: credentialKind, code: credentialCode.trim() || null, note: credentialNote.trim() },
      completed: false, aiEstimated: false, sourceRef: null, createdAt: now, updatedAt: now,
    };
    await upsertEventV2(event);
    setManualTitle('');
    setCredentialCode('');
    setCredentialNote('');
    setManualOpen(false);
    setMessage('手动事件已加入待排事件池。');
  };

  const pressureChoice = async (pressure: PressureLevel) => {
    try { await updateRestRules({ pressure }); }
    catch (error) { setMessage(error instanceof Error ? error.message : '防卷规则更新失败。'); }
  };

  const runSchedule = () => {
    setScheduling(true);
    setMessage('');
    const eventsToSchedule = eventsV2.filter((event) => !event.completed
      && (!scheduledEventIdsToday.has(event.id) || todayBlocks.some((block) => block.eventId === event.id && block.status === 'bumped')));
    const result = autoScheduleEventsAntiBurnout(eventsToSchedule, todayGaps, activeBlocksForToday,
      restRules, l3Memories.filter((memory) => memory.scope === 'PLANNER'));
    const traceSteps: Parameters<typeof buildPlanningAgentTrace>[0] = {
      supervisor: traceStep('SUPERVISOR', '本机规划总控', 'ok', '已读取当前待办与硬约束。', '本次未触发 LLM。'),
      estimatorOrMapper: traceStep('ESTIMATOR', '事件评估', estimateDraft ? 'ok' : 'warn',
        estimateDraft ? '使用已确认的事件语义字段。' : '复用事件池中的结构化事件。', '事件池由本机 SQLite 管理。'),
      planner: traceStep('PLANNER', '防卷排程', 'ok', `${result.placedBlocks.length} 个新积木已生成。`, '排程和休息留白由 autoScheduleEventsAntiBurnout 确定。'),
      auditor: traceStep('AUDITOR', '独立审计员', 'warn', '等待用户按需发起复核。', '审计输入不包含 L1、L2 或 L3 记忆。'),
    };
    setAgentTrace(buildPlanningAgentTrace(traceSteps));
    setScheduleDraft({ date: today, result, baseBlocks: activeBlocksForToday });
    setScheduling(false);
    setMessage(result.deferredEventIds.length ? `有 ${result.deferredEventIds.length} 件事件在当前留白规则下待安排。` : '防卷排程草案已就绪，确认后写入课表。');
  };

  const acceptSchedule = async () => {
    if (!scheduleDraft) return;
    const blocks = [...scheduleDraft.baseBlocks, ...scheduleDraft.result.placedBlocks];
    try {
      await replaceScheduledBlocksForDateV2(scheduleDraft.date, blocks);
      setScheduleDraft(null);
      setMessage('排程已按单日事务写入。');
    } catch (error) { setMessage(error instanceof Error ? error.message : '排程写入失败。'); }
  };

  const requestScheduleAudit = async () => {
    if (reviewing) {
      auditController.current?.abort();
      return;
    }
    const controller = new AbortController();
    auditController.current = controller;
    setReviewing(true);
    setAuditSummary('本机硬约束复核中…');
    const proposedBlocks = scheduleDraft?.result.placedBlocks ?? activeBlocksForToday;
    const hardDeadlines = eventsV2.filter((event) => event.category === 'ddl' && !event.completed && event.deadlineIso);
    const proposedChanges = proposedBlocks.flatMap((block) => hardDeadlines.some((event) => event.id === block.eventId)
      ? [{ eventId: block.eventId, fromStartMin: activeBlocksForToday.find((old) => old.eventId === block.eventId)?.startMin ?? block.startMin,
        toStartMin: block.startMin, toDate: block.date }]
      : []);
    const auditResult = auditScheduleAndNegotiation({
      snapshot: { start: 'start', goal: 'goal', now: 0, deadline: 1440, edges: [], tasks: [] },
      routePlan: { status: 'ok', reason: '', stops: [], arrival: 0, skipped: [], advice: [] },
      hardDeadlineEvents: hardDeadlines.map(({ id, title, deadlineIso, durationMin }) => ({ id, title, deadlineIso, durationMin })),
      proposedChanges,
    });
    let summary = auditResult.issues.length ? auditResult.issues.join('；') : '本机硬截止与当前排程检查通过。';
    let model: string | undefined;
    let latencyMs: number | undefined;
    let llmRan = false;
    try {
      const result = await callLlmJson<{ advice?: string }>(
        '你是无记忆的独立排程复核员。只能检查给出的本机审计结果并给出简短建议，不能更改或推翻硬约束。输入不含任何记忆。只返回 JSON，字段 advice。',
        JSON.stringify({ localAudit: auditResult, date: today, proposedBlocks, events: eventsV2.map(({ id, title, category, durationMin, deadlineIso }) => ({ id, title, category, durationMin, deadlineIso })) }),
        { signal: controller.signal },
      );
      if (!controller.signal.aborted && result.data.advice?.trim()) {
        summary = auditResult.issues.length ? `${summary} ${result.data.advice.trim()}` : result.data.advice.trim();
        model = result.model;
        latencyMs = result.latencyMs;
        llmRan = true;
      }
    } catch {
      // The local audit is the complete offline path.
    }
    if (!controller.signal.aborted) {
      const trace = buildPlanningAgentTrace({
        supervisor: traceStep('SUPERVISOR', '规划总控', 'ok', '按当前本机排程请求复核。', '未向模型发送记忆。'),
        estimatorOrMapper: traceStep('ESTIMATOR', '事件评估', 'ok', '使用既有结构化事件。', '字段来自已确认的事件池。'),
        planner: traceStep('PLANNER', '防卷规划', 'ok', scheduleDraft ? '复核当前候选排程。' : '复核课表中的已排积木。', '排程输入不包含记忆。'),
        auditor: { ...traceStep('AUDITOR', '独立审计员', auditResult.issues.length ? 'blocked' : llmRan ? 'ok' : 'warn',
          summary, 'auditScheduleAndNegotiation 使用零记忆硬约束输入。'), engine: llmRan ? 'llm' : 'deterministic',
          ...(model ? { model, latencyMs } : {}) },
      });
      setAgentTrace(trace);
      setLastAgentTrace(trace);
      setAuditSummary(summary);
      setMessage(llmRan ? `AI 复核已完成 · ${model}` : 'API Key 不可用或请求已离线，已采用本机零记忆审计。');
    }
    if (auditController.current === controller) auditController.current = null;
    setReviewing(false);
  };

  const submitNegotiation = async () => {
    if (negotiating) {
      negotiationController.current?.abort();
      return;
    }
    const text = negotiationInput.trim();
    if (!text) { setMessage('先输入一条排程意图。'); return; }
    const controller = new AbortController();
    negotiationController.current = controller;
    setNegotiating(true);
    try {
      const context: NegotiationInput = { events: eventsV2, blocks: scheduledBlocks, gaps: plannerGaps,
        restRules, l1History: l1History.slice(-MEMORY_GUARDRAILS.L1_MAX_TURNS), l3SupervisorMemories: l3Memories,
        nowDate: new Date() };
      const result = await runLazyNegotiationWithMobileLlm(text, context, controller.signal);
      if (controller.signal.aborted) return;
      setNegotiationDraft(result);
      setL1History(result.history.slice(-MEMORY_GUARDRAILS.L1_MAX_TURNS));
      setAgentTrace(result.trace);
      setNegotiationInput('');
      setMessage(result.engine === 'llm' ? `SUPERVISOR 已润色本轮回复 · ${result.model}` : '离线确定性协商已就绪。');
    } finally {
      if (negotiationController.current === controller) negotiationController.current = null;
      setNegotiating(false);
    }
  };

  const acceptNegotiation = async () => {
    if (!negotiationDraft) return;
    try {
      const changedEvents = negotiationDraft.events.filter((event) => {
        const current = eventsV2.find((item) => item.id === event.id);
        return current && current.durationMin !== event.durationMin;
      });
      for (const event of changedEvents) await upsertEventV2({ ...event, updatedAt: new Date().toISOString() });
      const dates = new Set([...scheduledBlocks.map((block) => block.date), ...negotiationDraft.blocks.map((block) => block.date)]);
      for (const date of dates) {
        const blocks = negotiationDraft.blocks.filter((block) => block.date === date);
        await replaceScheduledBlocksForDateV2(date, blocks);
      }
      setNegotiationDraft(null);
      setMessage('协商调整已写入事件池与单日积木。');
    } catch (error) { setMessage(error instanceof Error ? error.message : '协商写入失败。'); }
  };

  const saveLazyPhrase = async () => {
    if (!newPhrase.trim()) return;
    try { await addCustomPhrase('lazy', newPhrase.trim()); setNewPhrase(''); }
    catch (error) { setMessage(error instanceof Error ? error.message : '快捷短语保存失败。'); }
  };

  const createEmergency = async () => {
    const startMin = clockTextToMinute(emergencyStart);
    const endMin = clockTextToMinute(emergencyEnd);
    if (startMin === null || endMin === null || startMin < 0 || endMin > 1440 || endMin - startMin < 5) {
      setMessage('请填写有效时段，突发事项至少 5 分钟。');
      return;
    }
    const startDate = new Date(`${today}T00:00:00`);
    startDate.setMinutes(startMin);
    const endDate = new Date(`${today}T00:00:00`);
    endDate.setMinutes(endMin);
    const now = new Date().toISOString();
    const event: UnifiedEvent = {
      id: Crypto.randomUUID(), title: emergencyTitle.trim() || '突发紧急事项', category: 'fixed',
      durationMin: endMin - startMin, priority: 'HIGH', nodeId: null, placeName: '',
      deadlineText: `${formatClock(startMin)}–${formatClock(endMin)}`, deadlineIso: endDate.toISOString(),
      fixedStartMin: startMin, fixedEndMin: endMin,
      credential: { kind: 'plain', code: null, note: '' }, completed: false, aiEstimated: false,
      sourceRef: 'emergency-insert', createdAt: now, updatedAt: now,
    };
    try {
      await upsertEventV2(event);
      const bumped = await bumpBlocksForEmergencyV2(today, startMin, endMin);
      setScheduleDraft(null);
      setEmergencyOpen(false);
      setMessage(bumped.length ? `突发事项已加入，${bumped.length} 个积木等待重排。` : '突发事项已加入事件池。');
    } catch (error) { setMessage(error instanceof Error ? error.message : '突发插单失败。'); }
  };

  const setMobilityProfile = async (id: string) => {
    const profile = mobilityProfiles.find((item) => item.id === id);
    if (!profile) return;
    try {
      await selectMobilityProfile(id);
      setMobility(profile.id === 'walk' ? 'walk' : profile.id === 'snow' ? 'snow' : 'bike');
    } catch (error) { setMessage(error instanceof Error ? error.message : '通行方式更新失败。'); }
  };

  const selectedCount = draft.selectedTaskIds.length;
  const snapshot = aiDispatch?.nextDraft.stage === draft.stage && draft.stage === 3
    ? aiDispatch.snapshot : createSnapshot(draft, activeCampus, mobility);
  const result = snapshot && draft.stage === 3 ? (aiDispatch ? aiDispatch.plan : plan(snapshot)) : null;
  const reviewErrors = snapshot && result?.status === 'ok' ? audit(snapshot, result) : [];
  const canConfirm = Boolean(snapshot && result?.status === 'ok' && reviewErrors.length === 0);
  const bikeRecovery = snapshot && result ? suggestBikeRecovery(snapshot, result, mobility) : null;

  const toggleTask = (taskId: string) => {
    const selected = new Set(draft.selectedTaskIds);
    if (selected.has(taskId)) selected.delete(taskId);
    else if (selected.size < 8) selected.add(taskId);
    else setMessage('一段课间最多安排 8 件事。');
    updateDraft({ selectedTaskIds: [...selected] });
  };
  const toggleRequired = (taskId: string) => {
    updateDraft({ tasks: draft.tasks.map((task) => task.id === taskId ? { ...task, required: !task.required } : task) });
  };
  const addCustomTask = () => {
    if (!newLabel.trim()) { setMessage('先写下要办的事。'); return; }
    if (draft.tasks.length >= 8) { setMessage('一段课间最多安排 8 件事。'); return; }
    const service = Number(newService);
    const queue = Number(newQueue);
    if (!Number.isInteger(service) || service < 5 || service > 20 || !Number.isInteger(queue) || queue < 0 || queue > 1440) {
      setMessage('办理时间请填写 5–20 分钟，排队时间请填写 0–1440 分钟。'); return;
    }
    const task: CampusTask = { id: createStudyTaskId(Crypto.randomUUID()), label: newLabel.trim(), place: newPlace,
      service, queue, opens: 540, closes: 1080, priority: 1, required: false };
    addTask(task);
    setNewLabel('');
    setMessage('已加入课间待办。');
  };
  const continueFromTime = () => {
    if (!draft.start || !draft.goal || draft.start === draft.goal) { setMessage('出发地点和教室需要是两个不同地点。'); return; }
    const now = parseClock(draft.now);
    const classTime = parseClock(draft.classTime);
    if (now === null || classTime === null || classTime <= now) { setMessage('请核对出发时间和上课时间。'); return; }
    setStage(2);
  };
  const confirmTripPlan = () => {
    if (!snapshot || !result || !canConfirm) return;
    confirmTrip(snapshot, result);
    setStage(1);
    router.replace('/(tabs)');
  };
  const startMultiAgentRoute = () => {
    if (aiBusy) { routeController.current?.abort(); return; }
    const controller = new AbortController();
    routeController.current = controller;
    setAiBusy(true);
    setAiStatus('01 总控拆解…');
    setMessage('');
    void orchestrateMultiAgentDispatch(intentText, activeCampus, draft, setAiStatus, controller.signal)
      .then((dispatch) => {
        if (controller.signal.aborted) return;
        setAiDispatch(dispatch);
        setAgentTrace(dispatch.trace);
        setLastAgentTrace(dispatch.trace);
        if (dispatch.updatedCampus) {
          if (activeCampus.id.startsWith('custom:')) mergeCampusPatch(dispatch.updatedCampus);
          else {
            const base = clonePresetToCustomCampus(activeCampus.id as CampusPresetId);
            const updated = mergeMappedPlacesAndEdges(base, dispatch.updatedCampus);
            saveCustomCampus(updated);
            selectCampus(updated.id);
          }
        }
        updateDraft({ ...dispatch.nextDraft, tasks: dispatch.snapshot.tasks, selectedTaskIds: dispatch.snapshot.tasks.map((task) => task.id) });
        setMobility(dispatch.nextDraft.mobility);
        setAiStatus('');
        setMessage(dispatch.auditIssues.length ? '独立审计已拦截，请查看复核建议。' : '多级智能体已完成调度与独立审计。');
      })
      .catch((error) => setMessage(controller.signal.aborted ? '已取消 AI 调用，可继续手动安排。' : error instanceof Error ? error.message : '多级智能体调度失败。'))
      .finally(() => {
        if (routeController.current === controller) routeController.current = null;
        setAiBusy(false);
        setAiStatus('');
      });
  };

  const routeStartNode = findCampusNode(activeCampusV2.nodes, draft.start) ?? activeCampusV2.nodes.find((node) => node.id === activeCampusV2.defaultStartNodeId);
  const routeGoalNode = findCampusNode(activeCampusV2.nodes, draft.goal) ?? activeCampusV2.nodes.find((node) => node.id === activeCampusV2.defaultGoalNodeId);
  const topologyRoute = routeStartNode && routeGoalNode
    ? computeShortestPathV2(activeCampusV2, routeStartNode.id, routeGoalNode.id, activeMobilityProfile) : null;
  const filteredEvents = eventFilter === 'all' ? eventsV2 : eventsV2.filter((event) => event.category === eventFilter);
  const plannedMinutes = scheduleDraft ? scheduleDraft.baseBlocks.reduce((sum, block) => sum + block.endMin - block.startMin, 0)
    + scheduleDraft.result.placedBlocks.reduce((sum, block) => sum + block.endMin - block.startMin, 0) : 0;

  return (
    <ScreenEntrance variant="plan" motion={prefsV2.motion}>
      <View style={[styles.screen, { backgroundColor: theme.paper }]}>
        <AppCommandHeader index="03" module="PLAN" title="智能排程" />
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
          <View style={styles.modeTabs}>
            <ModeButton title="事件与AI排程" selected={planEntryMode === 'events'} onPress={() => changeMode('events')} theme={theme} />
            <ModeButton title="本段动线出发" selected={planEntryMode === 'route'} onPress={() => changeMode('route')} theme={theme} />
          </View>

          {planEntryMode === 'events' ? (
            <>
              <SectionHeading title="一句话拆解事件" detail="02C ESTIMATOR · 标签可逐枚移除，写入前仍可修改。" />
              <Card>
                <TextInput value={eventText} onChangeText={setEventText} placeholder={ESTIMATOR_EXAMPLE}
                  placeholderTextColor={theme.muted} style={styles.largeInput} multiline accessibilityLabel="一句话描述事件" />
                <View style={styles.inlineActions}>
                  <ActionButton title={estimating ? '取消 / 改手动' : '解析本句 →'} theme={theme} disabled={!eventText.trim() && !estimating}
                    onPress={() => void parseEvent()} />
                  <ActionButton title="填入示例" theme={theme} onPress={() => setEventText(ESTIMATOR_EXAMPLE)} />
                </View>
                {estimateDraft ? <View style={styles.semanticBox}>
                  <Text style={[styles.eyebrow, { color: theme.muted }]}>// SEMANTIC DECOMPOSITION</Text>
                  <Text style={[styles.eventTitle, { color: theme.ink }]}>{estimateDraft.event.title}</Text>
                  <View style={styles.chipRow}>
                    {estimateDraft.tags.map((tag, index) => <Pressable key={`${tag}-${index}`} onPress={() => setEstimateDraft((current) => current
                      ? { ...current, tags: current.tags.filter((_, tagIndex) => tagIndex !== index) } : current)}
                      style={[styles.tagChip, { borderColor: theme.line }]}>
                      <Text style={{ color: theme.ink, fontSize: 12 }}>{tag} ×</Text>
                    </Pressable>)}
                  </View>
                  <View style={styles.inlineActions}>
                    <ActionButton title="＋ 加入事件池" theme={theme} onPress={() => void addEstimatedEvent()} />
                    <ActionButton title="清除此解析" theme={theme} onPress={() => setEstimateDraft(null)} />
                  </View>
                </View> : null}
                <CollapsibleDrawer title="手动添加事件" initiallyOpen={manualOpen}>
                  <LabeledInput label="事件名称" value={manualTitle} onChangeText={setManualTitle} placeholder="例如：完成实验报告" />
                  <Text style={[styles.fieldLabel, { color: theme.ink }]}>分类</Text>
                  <View style={styles.chipRow}>{EVENT_CATEGORIES.map(({ id, label }) => <ChoicePill key={id} title={label}
                    selected={manualCategory === id} onPress={() => setManualCategory(id)} />)}</View>
                  <View style={styles.inputRow}>
                    <LabeledInput label="时长（分钟）" value={manualDuration} onChangeText={setManualDuration} keyboardType="number-pad" />
                    <View style={styles.flexField}><Text style={[styles.fieldLabel, { color: theme.ink }]}>优先级</Text>
                      <View style={styles.chipRow}>{(['HIGH', 'MID', 'LOW'] as const).map((priority) => <ChoicePill key={priority}
                        title={priority === 'HIGH' ? '高' : priority === 'MID' ? '中' : '低'} selected={manualPriority === priority}
                        onPress={() => setManualPriority(priority)} />)}</View>
                    </View>
                  </View>
                  <Text style={[styles.fieldLabel, { color: theme.ink }]}>地点节点</Text>
                  <View style={styles.chipRow}>{activeCampusV2.nodes.map((node) => <ChoicePill key={node.id} title={node.name}
                    selected={manualNodeId === node.id} onPress={() => setManualNodeId(node.id)} />)}</View>
                  <Text style={[styles.fieldLabel, { color: theme.ink }]}>通用凭据</Text>
                  <View style={styles.chipRow}>{([
                    ['pickup', '取件码'], ['food', '取餐码'], ['booking', '预约号'], ['plain', '普通任务'],
                  ] as [CredentialKind, string][]).map(([kind, label]) => <ChoicePill key={kind} title={label}
                    selected={credentialKind === kind} onPress={() => setCredentialKind(kind)} />)}</View>
                  <View style={styles.inputRow}>
                    <LabeledInput label="编号" value={credentialCode} onChangeText={setCredentialCode} placeholder="可留空" />
                    <LabeledInput label="备注" value={credentialNote} onChangeText={setCredentialNote} placeholder="凭据备注" />
                  </View>
                  <ActionButton title="加入事件池" theme={theme} onPress={() => void addManualEvent()} />
                </CollapsibleDrawer>
              </Card>

              <View style={styles.poolHeading}>
                <SectionHeading title="统一事件池" detail={`${eventsV2.length} 件 · SQLite 本地事件`} />
                <ActionButton title="⚡ 突发紧急插单" theme={theme} onPress={() => setEmergencyOpen(true)} />
              </View>
              <View style={styles.chipRow}>{EVENT_FILTERS.map(({ id, label }) => <ChoicePill key={id} title={label}
                selected={eventFilter === id} onPress={() => setEventFilter(id)} />)}</View>
              {bumpedBlocks.length ? <View style={styles.bumpedBanner}>
                <Text style={[styles.bumpedTitle, { color: theme.danger }]}>被突发挤出 · 待重排</Text>
                <Text style={{ color: theme.ink, lineHeight: 19 }}>{bumpedBlocks.map((block) => eventsV2.find((event) => event.id === block.eventId)?.title ?? '待办积木').join('、')}</Text>
                <View style={styles.inlineActions}>
                  <ActionButton title="去课表手拖" theme={theme} onPress={() => router.push('/(tabs)/schedule' as never)} />
                  <ActionButton title="AI 一键重排" theme={theme} onPress={runSchedule} />
                </View>
              </View> : null}
              {filteredEvents.map((event) => <EventCard key={event.id} event={event}
                blocks={scheduledBlocks.filter((block) => block.eventId === event.id)}
                onToggle={() => void setEventCompletedV2(event.id, !event.completed)}
                onDelete={() => void deleteEventV2(event.id)} theme={theme} />)}
              {!filteredEvents.length ? <Text style={[styles.emptyText, { color: theme.muted }]}>这个分类暂时没有事件。</Text> : null}

              <Card>
                <View style={styles.sectionHeadingRow}>
                  <SectionHeading title="协议传导管线" detail="01 总控 → 02 评估 → 03 规划 → 04 审计" />
                  <Text style={[styles.pipelineStatus, { color: theme.muted }]}>{auditSummary || 'AI 复核：默认关闭 · 省流零等待'}</Text>
                </View>
                <View style={styles.pipelineRow}>{[
                  ['01', '总控'], ['02', '评估'], ['03', '规划'], ['04', '审计'],
                ].map(([number, label], index) => <View key={number} style={[styles.pipelineStage, { borderColor: theme.line },
                  agentTrace?.steps[index]?.status === 'ok' && { backgroundColor: theme.greenSoft },
                  agentTrace?.steps[index]?.status === 'blocked' && { backgroundColor: theme.amberSoft }]}>
                  <Text style={[styles.pipelineNumber, { color: theme.muted }]}>{number}</Text>
                  <Text style={{ color: theme.ink, fontWeight: '700' }}>{label}</Text>
                </View>)}</View>
                <View style={styles.pressureRow}>{PRESSURE_OPTIONS.map(({ id, label, ratio }) => <ChoicePill key={id}
                  title={`${label} ${ratio}`} selected={restRules.pressure === id} onPress={() => void pressureChoice(id)} />)}</View>
                <View style={styles.inlineActions}>
                  <ActionButton title={reviewing ? '取消 / 改手动' : '请 AI 复核 →'} theme={theme} onPress={() => void requestScheduleAudit()} />
                  <ActionButton title={scheduling ? '处理中…' : '开始 AI 自动排程 →'} theme={theme}
                    disabled={scheduling} onPress={runSchedule} />
                </View>
                {scheduleDraft ? <View style={styles.loadBoard}>
                  <Text style={[styles.loadTitle, { color: theme.ink }]}>计划 {hours(plannedMinutes)}h │ 留白 {hours(scheduleDraft.result.summary.freeRestMin)}h</Text>
                  <Text style={{ color: theme.muted, lineHeight: 19 }}>
                    {scheduleDraft.result.placedBlocks.length} 个新积木 · {scheduleDraft.result.deferredEventIds.length} 件待安排 · 防卷上限 {Math.round(PRESSURE_FILL_RATIO[restRules.pressure] * 100)}%
                  </Text>
                  {scheduleDraft.result.placedBlocks.map((block) => <View key={block.id} style={styles.blockRow}>
                    <Text style={[styles.blockTime, { color: theme.ink }]}>{formatClock(block.startMin)}–{formatClock(block.endMin)}</Text>
                    <Text numberOfLines={1} style={[styles.blockName, { color: theme.muted }]}>{eventsV2.find((event) => event.id === block.eventId)?.title ?? '未命名事件'}</Text>
                  </View>)}
                  {!negotiationDraft ? <PrimaryButton title="采纳这套排程 ✓" onPress={() => void acceptSchedule()} /> : null}
                </View> : null}
                {agentTrace ? <AgentTracePanel trace={agentTrace} initiallyOpen /> : null}
              </Card>

              <Card>
                <SectionHeading title="多轮偷懒协商" detail="// TACTICAL COMMS · 硬截止由本机审计锁定" />
                <View style={styles.chipRow}>
                  {QUICK_LAZY_PHRASES.map((phrase) => <Pressable key={phrase} onPress={() => setNegotiationInput(phrase)}
                    style={[styles.tagChip, { borderColor: theme.line }]}><Text style={{ color: theme.ink, fontSize: 12 }}>{phrase}</Text></Pressable>)}
                  {customPhrases.filter((phrase) => phrase.kind === 'lazy').map((phrase) => <View key={phrase.id} style={styles.customPhrase}>
                    <Pressable onPress={() => setNegotiationInput(phrase.text)} style={[styles.tagChip, { borderColor: theme.line }]}>
                      <Text style={{ color: theme.ink, fontSize: 12 }}>{phrase.text}</Text>
                    </Pressable>
                    {!phrase.builtin ? <Pressable accessibilityLabel={`删除短语 ${phrase.text}`} onPress={() => void removeCustomPhrase(phrase.id)}
                      style={styles.phraseDelete}><Text style={{ color: theme.danger }}>×</Text></Pressable> : null}
                  </View>)}
                  <View style={styles.phraseAddRow}>
                    <TextInput value={newPhrase} onChangeText={setNewPhrase} placeholder="+ 自定义短语" placeholderTextColor={theme.muted} style={styles.phraseInput} />
                    <ActionButton title="新增" theme={theme} onPress={() => void saveLazyPhrase()} />
                  </View>
                </View>
                <Text style={[styles.roundCount, { color: theme.muted }]}>{Math.ceil(l1History.length / 2)} / 6 轮 · 退出即清</Text>
                <TextInput value={negotiationInput} onChangeText={setNegotiationInput} placeholder="告诉终端你今天想怎么安排"
                  placeholderTextColor={theme.muted} style={styles.largeInput} multiline accessibilityLabel="输入排程协商" />
                <ActionButton title={negotiating ? '取消 / 改手动' : '提交本轮协商 →'} theme={theme}
                  disabled={!negotiationInput.trim() && !negotiating} onPress={() => void submitNegotiation()} />
                {negotiationDraft ? <View style={styles.negotiationResult}>
                  <View style={styles.replyHeader}>
                    <Text style={[styles.eyebrow, { color: theme.muted }]}>SUPERVISOR · {negotiationDraft.engine.toUpperCase()}</Text>
                    {negotiationDraft.ddlLocked ? <Text style={[styles.lockBadge, { color: theme.danger, borderColor: theme.danger }]}>[DDL LOCK · 拒绝推迟]</Text> : null}
                  </View>
                  <Text style={[styles.replyText, { color: theme.ink }]}>{negotiationDraft.reply}</Text>
                  {negotiationDraft.diffs.map((diff, index) => {
                    const oldBlock = scheduledBlocks.find((block) => block.eventId === diff.eventId && block.status === 'placed');
                    const nextBlock = negotiationDraft.blocks.find((block) => block.eventId === diff.eventId && block.date === diff.date);
                    const title = eventsV2.find((event) => event.id === diff.eventId)?.title ?? diff.detail;
                    return <View key={`${diff.eventId}-${diff.kind}-${index}`} style={[styles.diffRow, { borderColor: theme.line }]}>
                      <Text numberOfLines={1} style={[styles.diffName, { color: theme.ink }]}>{title}</Text>
                      <Text style={[styles.diffTime, { color: theme.muted }]}>
                        {oldBlock ? `${oldBlock.date} ${formatClock(oldBlock.startMin)}` : '未排'} → {nextBlock ? `${nextBlock.date} ${formatClock(nextBlock.startMin)}` : '待安排'}
                      </Text>
                      <Text style={[styles.diffDetail, { color: theme.muted }]}>{diff.detail}</Text>
                    </View>;
                  })}
                  <PrimaryButton title="采纳本轮调整 ✓" onPress={() => void acceptNegotiation()} />
                </View> : null}
                {agentTrace && negotiationDraft ? <AgentTracePanel trace={negotiationDraft.trace} /> : null}
              </Card>
            </>
          ) : (
            <>
              <Card>
                <SectionHeading title="01 定课间" detail="先确定出发地点、教室与可用时间。" />
                <Text style={[styles.fieldLabel, { color: theme.ink }]}>通行方式</Text>
                <View style={styles.chipRow}>{mobilityProfiles.map((profile) => <ChoicePill key={profile.id}
                  title={`${profile.name} · ${profile.speedKmh} km/h`} selected={profile.id === activeMobilityProfile.id}
                  onPress={() => void setMobilityProfile(profile.id)} />)}</View>
                <Text style={[styles.fieldLabel, { color: theme.ink }]}>出发地点</Text>
                <View style={styles.chipRow}>{campusPlaces.map((place) => <ChoicePill key={`start-${place}`} title={place}
                  selected={draft.start === place} onPress={() => updateDraft({ start: place })} />)}</View>
                <Text style={[styles.fieldLabel, { color: theme.ink }]}>下一节课</Text>
                <View style={styles.chipRow}>{campusPlaces.map((place) => <ChoicePill key={`goal-${place}`} title={place}
                  selected={draft.goal === place} onPress={() => updateDraft({ goal: place })} />)}</View>
                <View style={styles.inputRow}>
                  <LabeledInput label="现在出发" value={draft.now} onChangeText={(now) => updateDraft({ now })} keyboardType="numbers-and-punctuation" placeholder="12:00" />
                  <LabeledInput label="上课时间" value={draft.classTime} onChangeText={(classTime) => updateDraft({ classTime })} keyboardType="numbers-and-punctuation" placeholder="13:00" />
                </View>
                <View style={styles.bufferRow}>
                  <Text style={[styles.fieldLabel, { color: theme.ink }]}>希望提前到 {draft.buffer} 分钟</Text>
                  <ActionButton title="−" theme={theme} onPress={() => updateDraft({ buffer: Math.max(0, draft.buffer - 5) })} />
                  <ActionButton title="＋" theme={theme} onPress={() => updateDraft({ buffer: Math.min(60, draft.buffer + 5) })} />
                </View>
                <Text style={[styles.fieldLabel, { color: theme.ink }]}>生效路径预览</Text>
                <CampusTopologyCanvas campus={activeCampusV2} mobility={activeMobilityProfile} mapView={prefsV2.mapView}
                  activeNodeIds={topologyRoute?.nodeIds} activeEdgeIds={topologyRoute ? edgeIdsForPath(activeCampusV2, topologyRoute.nodeIds) : undefined}
                  routeMinutes={topologyRoute?.minutes ?? null} compact />
                {topologyRoute ? <Text style={[styles.routeNote, { color: theme.muted }]}>{routeStartNode?.name} → {routeGoalNode?.name} · {topologyRoute.minutes} 分钟 · {activeMobilityProfile.short}</Text> : null}
                <ActionButton title="继续选择待办" theme={theme} onPress={continueFromTime} />
              </Card>
              <View style={styles.stepRow}>{([1, 2, 3] as const).map((step) => <Pressable key={step}
                accessibilityRole="button" accessibilityState={{ selected: draft.stage === step }} disabled={step > draft.stage}
                onPress={() => setStage(step)} style={[styles.stepTab, { borderColor: theme.line }, draft.stage === step && { backgroundColor: theme.signal }]}>
                <Text style={{ color: draft.stage === step ? theme.onSignal : theme.muted, fontSize: 12, fontWeight: '700' }}>
                  {String(step).padStart(2, '0')} / {step === 1 ? '定课间' : step === 2 ? '选待办' : '核路线'}
                </Text>
              </Pressable>)}</View>
              <Card>
                <SectionHeading title="02 选待办" detail={`已选 ${selectedCount} 件 · 最多 8 件 · 点选事项并标记必办。`} />
                {draft.tasks.map((task) => {
                  const selected = draft.selectedTaskIds.includes(task.id);
                  return <View key={task.id} style={[styles.taskRow, { borderColor: theme.line }, selected && { backgroundColor: theme.surfaceAlt }]}>
                    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: selected }} onPress={() => toggleTask(task.id)} style={styles.taskPick}>
                      <View style={[styles.checkbox, { borderColor: theme.line }, selected && { backgroundColor: theme.signal, borderColor: theme.signal }]}>
                        {selected ? <Text style={{ color: theme.onSignal, fontWeight: '900' }}>✓</Text> : null}
                      </View>
                      <View style={styles.flexField}><Text style={[styles.eventTitle, { color: theme.ink }]}>{task.label}</Text>
                        <Text style={{ color: theme.muted, fontSize: 12 }}>{task.place} · 办理 {task.service} 分 · 排队 {task.queue} 分</Text></View>
                    </Pressable>
                    <ActionButton title={task.required ? '必办' : '可选'} theme={theme} onPress={() => toggleRequired(task.id)} />
                  </View>;
                })}
                <LabeledInput label="待办名称" value={newLabel} onChangeText={setNewLabel} placeholder="例如：交材料" />
                <View style={styles.chipRow}>{campusPlaces.filter((place) => place !== draft.start && place !== draft.goal).map((place) =>
                  <ChoicePill key={place} title={place} selected={newPlace === place} onPress={() => setNewPlace(place)} />)}</View>
                <View style={styles.inputRow}>
                  <LabeledInput label="办理分钟" value={newService} onChangeText={setNewService} keyboardType="number-pad" />
                  <LabeledInput label="排队分钟" value={newQueue} onChangeText={setNewQueue} keyboardType="number-pad" />
                </View>
                <View style={styles.inlineActions}>
                  <ActionButton title="加入待办" theme={theme} onPress={addCustomTask} />
                  <ActionButton title="核对路线" theme={theme} onPress={() => setStage(3)} />
                </View>
              </Card>
              <Card>
                <SectionHeading title="多级智能体顺路调度" detail="总控拆解 → 校园建图 → 确定性路线规划 → 独立审计。" />
                <LabeledInput label="描述课间安排" value={intentText} onChangeText={setIntentText}
                  placeholder="我在图书馆，14:00去二教上课，顺路取快递再打印" multiline />
                <ActionButton title={aiBusy ? `${aiStatus || '处理中'} · 取消 / 改手动` : '启动多级智能体编排 →'}
                  theme={theme} disabled={!intentText.trim() && !aiBusy} onPress={startMultiAgentRoute} />
                {agentTrace ? <AgentTracePanel trace={agentTrace} initiallyOpen /> : null}
              </Card>
              {draft.stage === 3 ? <Card>
                <SectionHeading title="03 核路线" detail="确认前必须通过本机 AUDITOR 硬约束门禁。" />
                {!snapshot ? <Text style={{ color: theme.amber }}>请先检查出发和上课时间。</Text>
                  : result?.status === 'handoff' ? <Text style={{ color: theme.danger }}>{result.reason}</Text>
                    : result ? <>
                      <View style={styles.metricRow}>
                        <Metric label="预计到达" value={formatClock(result.arrival!)} theme={theme} />
                        <Metric label="最晚到达" value={formatClock(snapshot.deadline)} theme={theme} />
                        <Metric label="余量" value={`${routeMetrics(snapshot, result).adjustable_minutes} 分`} theme={theme} />
                      </View>
                      {buildTimeline(snapshot, result).map((part, index) => <View key={`${part.kind}-${part.start}-${index}`} style={styles.timelineRow}>
                        <Text style={[styles.timelineClock, { color: theme.ink }]}>{formatClock(part.start)}–{formatClock(part.end)}</Text>
                        <View style={styles.flexField}><Text style={[styles.eventTitle, { color: theme.ink }]}>{part.title}</Text>
                          <Text style={{ color: theme.muted, fontSize: 12 }}>{part.place} · {part.minutes} 分钟</Text></View>
                      </View>)}
                      {result.skipped.length ? <Text style={{ color: theme.amber }}>待办暂缓：{result.skipped.map((id) => snapshot.tasks.find((task) => task.id === id)?.label).filter(Boolean).join('、')}</Text> : null}
                      {reviewErrors.map((error) => <Text key={error} style={{ color: theme.danger }}>{error}</Text>)}
                      {bikeRecovery?.suggested && bikeRecovery.result ? <Text style={{ color: theme.muted }}>{bikeRecovery.message}</Text> : null}
                      {!reviewErrors.length && result.status === 'ok' ? <Text style={{ color: theme.green, fontWeight: '700' }}>独立审计通过 · 可以确认出发</Text> : null}
                    </> : null}
                <View style={styles.inlineActions}><ActionButton title="返回待办" theme={theme} onPress={() => setStage(2)} />
                  <PrimaryButton title="确认并进入 01 行程" onPress={confirmTripPlan} disabled={!canConfirm} /></View>
              </Card> : null}
            </>
          )}
          {message ? <Text accessibilityRole="alert" style={[styles.message, { color: theme.danger }]}>{message}</Text> : null}
        </ScrollView>
        <Modal visible={emergencyOpen} transparent animationType="fade" onRequestClose={() => setEmergencyOpen(false)}>
          <View style={styles.modalBackdrop}><View style={[styles.modalPanel, { backgroundColor: theme.panel, borderColor: theme.line }]}>
            <SectionHeading title="突发紧急插单" detail="登记固定时段，并弹回与之冲突的积木。" />
            <LabeledInput label="紧急事项" value={emergencyTitle} onChangeText={setEmergencyTitle} />
            <View style={styles.inputRow}>
              <LabeledInput label="开始时间" value={emergencyStart} onChangeText={setEmergencyStart} placeholder="16:00" />
              <LabeledInput label="结束时间" value={emergencyEnd} onChangeText={setEmergencyEnd} placeholder="16:30" />
            </View>
            <View style={styles.inlineActions}>
              <ActionButton title="取消" theme={theme} onPress={() => setEmergencyOpen(false)} />
              <ActionButton title="插入并弹回冲突积木" theme={theme} onPress={() => void createEmergency()} />
            </View>
          </View></View>
        </Modal>
      </View>
    </ScreenEntrance>
  );
}

function buildPlannerGaps({ courseCatalog, dayOverrides, activeCampusV2, activeMobilityProfile, restRules, bufferMin, minimumGap, days }: {
  courseCatalog: ReturnType<typeof useAppState>['courseCatalog'];
  dayOverrides: ReturnType<typeof useAppState>['dayOverrides'];
  activeCampusV2: ReturnType<typeof useAppState>['activeCampusV2'];
  activeMobilityProfile: ReturnType<typeof useAppState>['activeMobilityProfile'];
  restRules: ReturnType<typeof useAppState>['restRules'];
  bufferMin: number;
  minimumGap: number;
  days: number;
}): PlannerGap[] {
  return Array.from({ length: days }, (_, offset) => localDateOffset(offset)).flatMap((date) =>
    computeDayGapsV2(courseCatalog, date, dayOverrides, activeCampusV2, activeMobilityProfile,
      { bufferMin, minGapThresholdMin: minimumGap, restRules }).map((gap) => ({
        id: gap.id, date: gap.date, startMin: gap.startMin, endMin: gap.endMin,
        usableStartMin: gap.usableStartMin, usableEndMin: gap.usableEndMin,
      })));
}

function localDateOffset(offset: number): string {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function clockTextToMinute(text: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const hoursValue = Number(match[1]);
  const minutesValue = Number(match[2]);
  if (hoursValue > 24 || minutesValue > 59 || (hoursValue === 24 && minutesValue !== 0)) return null;
  return hoursValue * 60 + minutesValue;
}

function hours(minutes: number): string { return (minutes / 60).toFixed(1); }

function findCampusNode(nodes: ReturnType<typeof useAppState>['activeCampusV2']['nodes'], place: string) {
  const normalized = place.trim().toLocaleLowerCase();
  return nodes.find((node) => node.id === place || node.name.trim().toLocaleLowerCase() === normalized
    || node.code.trim().toLocaleLowerCase() === normalized
    || node.aliases.some((alias) => alias.trim().toLocaleLowerCase() === normalized));
}

function traceStep<Role extends AgentTierStep['roleCode']>(roleCode: Role, roleName: string, status: AgentTierStep['status'], summary: string, detail: string) {
  return { roleCode, roleName, engine: 'deterministic' as const, status, summary, detail } as Omit<AgentTierStep, 'tier'> & { roleCode: Role };
}

function edgeIdsForPath(campus: ReturnType<typeof useAppState>['activeCampusV2'], nodeIds: string[]): string[] {
  return nodeIds.slice(0, -1).flatMap((from, index) => {
    const to = nodeIds[index + 1];
    const edge = campus.edges.find((candidate) => (candidate.from === from && candidate.to === to)
      || (candidate.from === to && candidate.to === from));
    return edge ? [edge.id] : [];
  });
}

function ModeButton({ title, selected, onPress, theme }: { title: string; selected: boolean; onPress: () => void; theme: ThemeTokens }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={onPress}
    style={[modeButtonStyles.button, { borderColor: theme.line, backgroundColor: selected ? theme.cmdBg : theme.panel }]}>
    <Text numberOfLines={1} style={{ color: selected ? theme.cmdFg : theme.muted, fontWeight: '800', fontSize: 13 }}>{title}</Text>
  </Pressable>;
}

function ActionButton({ title, onPress, theme, disabled = false }: { title: string; onPress: () => void; theme: ThemeTokens; disabled?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} onPress={onPress} disabled={disabled}
    style={[actionButtonStyles.button, { borderColor: theme.line, backgroundColor: theme.panel }, disabled && actionButtonStyles.disabled]}>
    <Text style={{ color: theme.ink, fontSize: 13, fontWeight: '800', textAlign: 'center' }}>{title}</Text>
  </Pressable>;
}

function EventCard({ event, blocks, onToggle, onDelete, theme }: {
  event: UnifiedEvent; blocks: ScheduledBlock[]; onToggle: () => void; onDelete: () => void; theme: ThemeTokens;
}) {
  const rail = EVENT_CATEGORIES.find(({ id }) => id === event.category)?.rail ?? theme.line;
  return <View style={[eventCardStyles.card, { backgroundColor: theme.panel, borderColor: theme.line, borderLeftColor: rail }]}>
    <View style={eventCardStyles.main}>
      <Text style={[eventCardStyles.meta, { color: theme.muted }]}>{EVENT_CATEGORIES.find(({ id }) => id === event.category)?.label}
        {' · '}{event.durationMin} 分 · {event.priority}{event.aiEstimated ? ' · AI估 · 可改' : ''}</Text>
      <Text style={[eventCardStyles.title, { color: theme.ink }]}>{event.completed ? '✓ ' : ''}{event.title}</Text>
      <Text style={[eventCardStyles.meta, { color: theme.muted }]}>{event.placeName || '未指定地点'}{event.deadlineText ? ` · ${event.deadlineText}` : ''}</Text>
      {blocks.map((block) => <Text key={block.id} style={[eventCardStyles.meta, { color: block.status === 'bumped' ? theme.danger : theme.muted }]}>
        {block.status === 'bumped' ? '被突发挤出 · 待重排' : block.status === 'done' ? '已完成积木' : '已排'} · {block.date} {formatClock(block.startMin)}–{formatClock(block.endMin)}
      </Text>)}
    </View>
    <View style={eventCardStyles.actions}>
      <Pressable accessibilityRole="button" accessibilityLabel={event.completed ? '恢复事件' : '完成事件'} onPress={onToggle}
        style={[eventCardStyles.iconButton, { borderColor: theme.line }]}><Text style={{ color: theme.ink }}>{event.completed ? '↺' : '✓'}</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="删除事件" onPress={onDelete}
        style={[eventCardStyles.iconButton, { borderColor: theme.line }]}><Text style={{ color: theme.danger }}>×</Text></Pressable>
    </View>
  </View>;
}

function Metric({ label, value, theme }: { label: string; value: string; theme: ThemeTokens }) {
  return <View style={metricStyles.metric}><Text style={{ color: theme.muted, fontSize: 11 }}>{label}</Text>
    <Text style={{ color: theme.ink, fontSize: 19, fontWeight: '800', fontVariant: ['tabular-nums'] }}>{value}</Text></View>;
}

const modeButtonStyles = StyleSheet.create({ button: { flex: 1, minWidth: 0, minHeight: 48, borderWidth: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 } });
const actionButtonStyles = StyleSheet.create({ button: { minHeight: 42, minWidth: 82, maxWidth: '100%', flexGrow: 1, borderWidth: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 11, paddingVertical: 8 }, disabled: { opacity: 0.45 } });
const eventCardStyles = StyleSheet.create({ card: { borderWidth: 1, borderLeftWidth: 4, padding: 12, flexDirection: 'row', gap: 10 }, main: { flex: 1, minWidth: 0, gap: 4 }, meta: { fontSize: 11, lineHeight: 16 }, title: { fontSize: 15, fontWeight: '800', flexShrink: 1 }, actions: { flexDirection: 'row', gap: 6 }, iconButton: { width: 34, height: 34, borderWidth: 1, alignItems: 'center', justifyContent: 'center' } });
const metricStyles = StyleSheet.create({ metric: { flex: 1, minWidth: 0, gap: 5 } });

function makeStyles(theme: ThemeTokens) { return StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, paddingBottom: 36, gap: 14, maxWidth: 720, width: '100%', alignSelf: 'center' },
  modeTabs: { flexDirection: 'row', gap: 8 },
  largeInput: { minHeight: 84, maxWidth: '100%', borderWidth: 1, borderColor: theme.line, backgroundColor: theme.paper, color: theme.ink, padding: 12, fontSize: 15, textAlignVertical: 'top' },
  inlineActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'stretch', gap: 8 },
  semanticBox: { borderLeftWidth: 3, borderLeftColor: theme.signal, paddingLeft: 12, gap: 10 },
  eyebrow: { fontFamily: 'Saira', fontSize: 10, fontWeight: '800', letterSpacing: 0.6 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 7, minWidth: 0 },
  tagChip: { minHeight: 34, borderWidth: 1, paddingHorizontal: 9, alignItems: 'center', justifyContent: 'center' },
  fieldLabel: { fontSize: 13, fontWeight: '800' },
  eventTitle: { fontSize: 15, fontWeight: '800' },
  inputRow: { flexDirection: 'row', gap: 10 },
  flexField: { flex: 1, minWidth: 0, gap: 7 },
  poolHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 },
  bumpedBanner: { borderWidth: 1, borderColor: theme.danger, backgroundColor: theme.amberSoft, padding: 12, gap: 9 },
  bumpedTitle: { fontSize: 15, fontWeight: '900' },
  emptyText: { textAlign: 'center', paddingVertical: 14 },
  sectionHeadingRow: { gap: 7 },
  pipelineStatus: { fontSize: 11, lineHeight: 16 },
  pipelineRow: { flexDirection: 'row', gap: 5 },
  pipelineStage: { flex: 1, minWidth: 0, minHeight: 52, borderWidth: 1, padding: 7, gap: 3 },
  pipelineNumber: { fontFamily: 'Saira', fontSize: 10, fontWeight: '800' },
  pressureRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  loadBoard: { borderTopWidth: 1, borderColor: theme.line, paddingTop: 12, gap: 8 },
  loadTitle: { fontSize: 16, fontWeight: '900', fontVariant: ['tabular-nums'] },
  blockRow: { minHeight: 34, flexDirection: 'row', alignItems: 'center', gap: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.line },
  blockTime: { width: 94, fontFamily: 'Saira', fontSize: 12, fontWeight: '800', fontVariant: ['tabular-nums'] },
  blockName: { flex: 1, minWidth: 0, fontSize: 12 },
  customPhrase: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  phraseDelete: { minWidth: 24, minHeight: 30, alignItems: 'center', justifyContent: 'center' },
  phraseAddRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center', width: '100%' },
  phraseInput: { flex: 1, minWidth: 120, height: 42, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.paper, paddingHorizontal: 10, color: theme.ink },
  roundCount: { fontFamily: 'Saira', fontSize: 11, fontWeight: '800' },
  negotiationResult: { gap: 10, borderTopWidth: 1, borderColor: theme.line, paddingTop: 12 },
  replyHeader: { flexDirection: 'row', justifyContent: 'space-between', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  lockBadge: { borderWidth: 1, paddingHorizontal: 7, paddingVertical: 4, fontSize: 11, fontWeight: '900' },
  replyText: { fontSize: 14, lineHeight: 22 },
  diffRow: { borderLeftWidth: 2, paddingLeft: 9, paddingVertical: 4, gap: 3 },
  diffName: { fontSize: 13, fontWeight: '800' },
  diffTime: { fontFamily: 'Saira', fontSize: 11, fontVariant: ['tabular-nums'] },
  diffDetail: { fontSize: 11, lineHeight: 16 },
  stepRow: { flexDirection: 'row', gap: 7 },
  stepTab: { flex: 1, minWidth: 0, minHeight: 38, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  bufferRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  routeNote: { fontSize: 12 },
  taskRow: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, padding: 10 },
  taskPick: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 9 },
  checkbox: { width: 23, height: 23, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  metricRow: { flexDirection: 'row', gap: 8 },
  timelineRow: { flexDirection: 'row', gap: 10, alignItems: 'center', borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.line, paddingVertical: 8 },
  timelineClock: { width: 102, fontFamily: 'Saira', fontSize: 11, fontWeight: '800', fontVariant: ['tabular-nums'] },
  message: { fontSize: 13, textAlign: 'center', lineHeight: 19 },
  modalBackdrop: { flex: 1, backgroundColor: '#0009', justifyContent: 'center', padding: 18 },
  modalPanel: { width: '100%', maxWidth: 520, alignSelf: 'center', borderWidth: 1, padding: 16, gap: 14 },
}); }
