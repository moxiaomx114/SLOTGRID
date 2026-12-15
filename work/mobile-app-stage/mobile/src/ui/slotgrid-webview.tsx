import { applyPlannedBatch, deleteHabitScheduleEvent, listDeletedBuiltinPhrases, listPresetPhraseRecords, listScheduledBlocks as listDateBlocks, listEvents as listSavedEvents } from '@/src/data/v2-store';
import { createSyncV2StorageBridge, synchronizeStoredV2 } from '@/src/data/v2-store';
import { createSyncV2Api, confirmAgentDispatchV2, dispatchAgentV2, getRunV2, listConflictsV2, listHabitInstancesV2, listHabitRulesV2, listRunsV2, loadCredentials, patchRunV2, rollHabitInstancesV2, setHabitInstanceStatusV2, undoPlanBatchV2, PinnedSyncClient } from '@/src/data/sync-client';
import * as Crypto from 'expo-crypto';
import type { CampusProfileV2 as ImportCampusProfile } from '@/src/domain/contracts';
import { File } from 'expo-file-system';
import { router } from 'expo-router';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  BackHandler,
  Linking,
  PermissionsAndroid,
  Platform,
  Pressable,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { addLiveScheduleActionListener, getLiveReminderCapabilitiesAsync, openOverlayPermissionSettingsAsync, openPromotedNotificationSettingsAsync, type LiveScheduleActionEvent } from 'lan-pinned-fetch';

import {
  dispatchSlotgridBridgeCall,
  mergeMappedGraphIntoCampusV2,
  serializeBridgeState,
  normalizeSnapshotCampusEdge,
  type BridgePushEvent,
  type BridgeResponse,
  type SlotgridBridgeHandlers,
} from '@/src/bridge/slotgrid-bridge';
import {
  clearMobileLlmKey,
  loadLlmProviderConfig,
  runCampusMapperAgent,
  runEventEstimatorWithMobileLlm,
  runLazyNegotiationWithMobileLlm,
  parsePeriodScheduleTextLocal,
  runPeriodScheduleAgentWithLlm,
  runScheduleAgentWithLlm,
  saveLlmProviderConfig,
  testLlmConnection,
} from '@/src/data/mobile-llm';
import { loadDraft, saveDraft } from '@/src/data/repository';
import { dispatchMobileAgentCommand, type MobileAgentRuntimeContext } from '@/src/data/mobile-agent';
import { expandHabitRulesForWeek } from '@/src/domain/habit-schedule';
import type { AgentStageEvent, AgentStageListener } from '@/src/domain/mobile-multi-agent';
import { buildRouteAgentTrace } from '@/src/domain/agent-orchestration';
import { exportCampusV2ShareJson } from '@/src/domain/campus-v2';
import { effectivePeriodPairs } from '@/src/domain/custom-campus';
import type {
  AppPrefsV2,
  CampusProfileV2,
  CustomPhraseKind,
  EpisodicSample,
  EpisodicSampleKind,
  L1NegotiationTurn,
  MemoryScope,
  MobilityProfile,
  RestRules,
  ScheduledBlock,
  UnifiedEvent,
} from '@/src/domain/contracts';
import { summarizeL3Budget } from '@/src/domain/evolution-v2';
import { buildTodayHabitEntries, type TodayHabitEntry } from '@/src/domain/today-habits';
import { DEFAULT_MODEL } from '@/src/domain/openai-compatible';
import { affectedPlannerDates, enforcePlannerAudit, persistNegotiation, requirePlannerDraft } from '@/src/domain/planner-commit';
import { speedToRatio } from '@/src/domain/mobility-v2';
import {
  addLocalDays,
  applyPlannerL3Preferences,
  auditPlannerBlocks,
  isLocalDate,
  isRecurringEventCompletedOn,
  autoScheduleEventsAntiBurnout,
  parseNaturalPlanCommand,
  planMultiDayCycleWindows,
  type CycleWindowOptions,
  type PlannerGap,
} from '@/src/domain/planner-v2';
import {
  extractScheduleFileTextForAi,
  normalizeScheduleCoursesWithBuildings,
  parseScheduleFileForPreview,
  parseScheduleTextAuto,
  type ScheduleFileForAi,
  type ScheduleFileOptions,
} from '@/src/domain/schedule-file';
import {
  buildPeriodScheduleFromLlm,
  detectScheduleConflicts,
  normalizeIsoDate,
  type ScheduleCourse,
} from '@/src/domain/schedule-intelligence';
import { computeDayGapsV2, normalizeRestRulesLunchV2, smoothJustExpiredBlocks, trimGapsForCurrentTime } from '@/src/domain/slots-v2';
import { parseClock } from '@/src/domain/time';
import { useAppState, useThemeTokens } from '@/src/state/app-state';
import { triggerHaptic } from '@/src/ui/motion';

const WEBVIEW_SNAPSHOT_KEY = 'slotgrid_webview_snapshot';
const APP_VERSION = '2.10.14';
const ANDROID_ASSET_URI = 'file:///android_asset/slotgrid/index.html';

function localIsoDate(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function plannerGapsForDate(s: ReturnType<typeof useAppState>, date: string, now: Date): PlannerGap[] {
  const gaps = computeDayGapsV2(s.courseCatalog, date,
    s.dayOverrides.filter((item) => !item.campusId || item.campusId === s.activeCampusV2.id),
    s.activeCampusV2, s.activeMobilityProfile,
    { bufferMin: s.draft.buffer, minGapThresholdMin: s.prefsV2.minGapThresholdMin, restRules: s.restRules });
  return trimGapsForCurrentTime(gaps, date, localIsoDate(now), localNowMin(now), s.prefsV2.minGapThresholdMin);
}

function localNowMin(date = new Date()): number {
  return date.getHours() * 60 + date.getMinutes();
}

function mondayIsoDate(date = new Date()): string {
  const copy = new Date(date);
  copy.setDate(copy.getDate() - ((copy.getDay() + 6) % 7));
  return localIsoDate(copy);
}

function escapeForInjectedJs(json: string): string {
  return JSON.stringify(json).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function optionalSampleCampusId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const id = asString(value).trim();
  if (!id) throw new Error('校区 ID 必须为非空字符串。');
  return id;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function mergeHabitRuleRecords(
  store: Awaited<ReturnType<typeof createSyncV2StorageBridge>>,
  remoteRules: Array<Record<string, unknown>>,
  localRules: Array<Record<string, unknown>>,
  campusId: string,
): Promise<Array<Record<string, unknown>>> {
  const visibleRemote = (await Promise.all(remoteRules.map(async (rule) => {
    if (typeof rule.id !== 'string' || (rule.campusId && rule.campusId !== campusId)) return null;
    const localEntity = await store.getEntity('habit_rule', rule.id);
    return localEntity?.deleted ? null : rule;
  }))).filter((rule): rule is Record<string, unknown> => rule !== null);
  const merged = new Map(visibleRemote.map((rule) => [String(rule.id), rule]));
  for (const rule of localRules) {
    if (typeof rule.id === 'string' && (!rule.campusId || rule.campusId === campusId)) merged.set(rule.id, rule);
  }
  return [...merged.values()];
}

function relayDesktopRunEvents(raw: unknown, onStage?: AgentStageListener): Array<Record<string, unknown>> {
  const page = isPlainRecord(raw) ? raw : {};
  const items = Array.isArray(page.items) ? page.items.filter(isPlainRecord)
    : Array.isArray(raw) ? raw.filter(isPlainRecord) : [];
  for (const item of items) {
    const stageData = isPlainRecord(item.payload) ? item.payload : {};
    const agent = asString(stageData.agent, asString(item.actor));
    const phase = asString(item.phase);
    if (!agent || !['agent_stage_started', 'stage_started', 'agent_stage_completed', 'stage_completed'].includes(phase)) continue;
    const codes = stageData.audit_codes ?? stageData.auditCodes;
    const labels: Record<string, string> = {
      Orchestrator: '意图路由', Structurer: '结构化', Planner: '规划',
      'Zero-Memory Auditor': '零记忆审计', 'Controlled Revision': '自动修订',
    };
    const event: AgentStageEvent = {
      type: phase.endsWith('started') ? 'stage_started' : 'stage_completed',
      stage: {
        agent,
        label: labels[agent] || agent,
        engine: asString(stageData.engine) === 'deterministic' ? 'deterministic' : 'gateway',
        status: phase.endsWith('started') ? 'running' : asString(stageData.status, phase),
        durationMs: Number.isFinite(Number(stageData.duration_ms ?? stageData.durationMs))
          ? Number(stageData.duration_ms ?? stageData.durationMs) : undefined,
        summary: asString(stageData.summary),
        auditCodes: Array.isArray(codes) ? codes.filter((code): code is string => typeof code === 'string') : [],
        ...(typeof stageData.model === 'string' ? { model: stageData.model } : {}),
      },
    };
    onStage?.(event);
  }
  return items;
}

async function dispatchDesktopAgentWithProgress(
  credentials: NonNullable<Awaited<ReturnType<typeof loadCredentials>>>,
  command: { text: string; date: string; pressure: 'relaxed' | 'balanced' | 'sprint'; campusId: string; nowMin?: number },
  onStage?: AgentStageListener,
): Promise<unknown> {
  const response = await dispatchAgentV2(credentials, {
    text: command.text, date: command.date, pressure: command.pressure,
    campus_id: command.campusId, horizon_days: 7, async: true,
    ...(command.nowMin === undefined ? {} : { now_min: command.nowMin }),
  });
  const body = isPlainRecord(response) ? response : {};
  let run = isPlainRecord(body.run) ? body.run : {
    id: asString(body.runId), status: asString(body.status),
  };
  let result = isPlainRecord(body.result) ? body.result : null;
  let eventItems = relayDesktopRunEvents(body.events, onStage);
  let afterSeq = eventItems.reduce((highest, item) => Math.max(highest, Number(item.seq) || 0), 0);
  const resultRunId = isPlainRecord(body.result) ? asString(body.result.runId) : '';
  const runId = asString(run.id, asString(body.runId, resultRunId));
  const activeStatuses = new Set(['queued', 'running']);
  const deadline = Date.now() + 170_000;
  while (runId && activeStatuses.has(asString(run.status)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const page = await getRunV2(credentials, runId, { afterSeq: afterSeq || undefined, limit: 100 });
    const pageRecord = isPlainRecord(page) ? page : {};
    const runPage = isPlainRecord(pageRecord.run) ? pageRecord.run : {};
    const fetchedEvents = relayDesktopRunEvents(pageRecord.events, onStage);
    eventItems = [...eventItems, ...fetchedEvents];
    afterSeq = fetchedEvents.reduce((highest, item) => Math.max(highest, Number(item.seq) || 0), afterSeq);
    run = runPage;
    result = isPlainRecord(runPage.result) ? runPage.result : result;
  }
  if (runId && activeStatuses.has(asString(run.status))) throw new Error('电脑端排程仍在运行，请稍后查看运行记录。');
  if (!result && isPlainRecord(run.result)) result = run.result;
  if (!result && ['failed', 'stopped', 'audit_blocked'].includes(asString(run.status))) {
    const failure = isPlainRecord(run.error) ? asString(run.error.message, asString(run.error.diagnostic)) : '';
    throw new Error(failure || '电脑端多级排程未能完成。');
  }
  return { ...body, run, result, ...(eventItems.length ? { events: { items: eventItems } } : {}) };
}

type CachedScheduleFile = ScheduleFileForAi & {
  campusId: string;
  requestSeq: number;
  termStart: string;
  periods: unknown;
  truncated: boolean;
};

async function parseScheduleWithAi(text: string, options: ScheduleFileOptions, s: ReturnType<typeof useAppState>) {
  const response = await runScheduleAgentWithLlm(
    text,
    options.termStart,
    {
      name: s.activeCampusV2.name,
      places: s.activeCampusV2.nodes.flatMap((node) => [node.name, ...node.aliases]),
    },
    options.periods,
    s.l3Memories,
  );
  const detected = buildPeriodScheduleFromLlm(
    response.data.detectedPeriods, response.data.periodCount, options.periods, response.data.rawCourses,
  );
  const periodSchedule = detected.detectedFromSource ? {
    ...s.activeCampusV2.periodSchedule,
    id: `imported_${detected.periodCount}_${detected.periods[0]?.startTime || '0800'}`,
    name: `${detected.periods[0]?.startTime || '08:00'} · ${detected.periodCount} 节`,
    periods: detected.periods,
    morningCount: detected.periods.filter((period) => parseClock(period.startTime)! < 12 * 60).length,
    afternoonCount: detected.periods.filter((period) => parseClock(period.startTime)! >= 12 * 60 && parseClock(period.startTime)! < 18 * 60).length,
    eveningCount: detected.periods.filter((period) => parseClock(period.startTime)! >= 18 * 60).length,
    winterOffsetMin: s.activeCampusV2.periodSchedule.winterOffsetMin ?? 0,
  } : undefined;
  const mapped = normalizeScheduleCoursesWithBuildings(
    response.data.courses, response.data.discoveredBuildings, s.activeCampusV2.nodes, true,
  );
  return {
    courses: mapped.courses,
    unmapped: mapped.unmapped,
    conflicts: detectScheduleConflicts(mapped.courses),
    summary: `${response.data.summary} · ${response.latencyMs}ms`,
    ...(detected.detectedFromSource ? { detectedPeriodSchedule: detected, periodCount: detected.periodCount } : {}),
    periodSchedule,
    courseCount: mapped.courses.length,
    sourceCourseCount: response.data.sourceCourseCount,
  };
}

export function SlotgridWebApp() {
  const appState = useAppState();
  const theme = useThemeTokens();
  const insets = useSafeAreaInsets();
  const webViewRef = useRef<WebView<Record<string, unknown>> | null>(null);
  const backgroundAtRef = useRef<number | null>(null);
  const webReadyRef = useRef(false);
  const canHandleBackRef = useRef(false);
  const lastRestoreRevision = useRef(appState.backupRestoreRevision);
  const schedulePreview = useRef<{ campusId: string; requestSeq: number; courses: ScheduleCourse[]; periodSchedule?: ImportCampusProfile['periodSchedule'] } | null>(null);
  const scheduleFile = useRef<CachedScheduleFile | null>(null);
  const autoSchedulePreviewRef = useRef<{
    previewId: string; campusId: string; date: string; blocks: ScheduledBlock[];
    auditErrors: string[]; ddlLocked: boolean; createdAt: number;
  } | null>(null);
  const negotiationDraftRef = useRef<{
    draftId: string; campusId: string; today: string; dates: string[]; events: UnifiedEvent[];
    blocks: ScheduledBlock[]; baseBlocks: ScheduledBlock[]; baseEvents: UnifiedEvent[];
    auditErrors: string[]; ddlLocked: boolean; createdAt: number;
  } | null>(null);
  const naturalPlanPreviewRef = useRef<{ campusId: string; events: UnifiedEvent[]; blocks: ScheduledBlock[]; replaceBlockIds: string[]; label: string } | null>(null);
  const cyclePreviewRef = useRef<{ eventId: string; campusId: string; blocks: ScheduledBlock[]; replaceBlockIds: string[]; label: string; slots: Array<{ date: string; selectedSlot: { gapId: string; startMin: number; endMin: number } | null; alternatives: Array<{ gapId: string; startMin: number; endMin: number }> }> } | null>(null);
  const mobileAgentDraftRef = useRef<{
    result: Awaited<ReturnType<typeof dispatchMobileAgentCommand>>; campusId: string; date: string;
    events: UnifiedEvent[]; blocks: ScheduledBlock[]; habitRules: Array<Record<string, unknown>>;
    habitInstances: Array<Record<string, unknown>>; skipInstance: Record<string, unknown> | null;
    replaceBlockIds: string[]; deletePreview?: Record<string, unknown>;
  } | null>(null);
  const localAgentUndoRef = useRef<{
    opId: string; campusId: string; eventIds: string[];
    restoreEvents: UnifiedEvent[];
    restoreBlocks: ScheduledBlock[];
    beforeRules: Array<Record<string, unknown>>;
    beforeInstances: Array<Record<string, unknown>>; ruleIds: string[]; instanceIds: string[];
  } | null>(null);
  const rolledHabitDatesRef = useRef(new Set<string>());
  const negotiationRequest = useRef(0);
  const campusMapPreview = useRef<{ campusId: string; requestSeq: number; campus: ImportCampusProfile; baseUpdatedAt: string } | null>(null);
  const scheduleRequest = useRef<object | null>(null);
  const mapRequest = useRef<object | null>(null);
  const pendingLiveActionRef = useRef<LiveScheduleActionEvent | null>(null);
  const [webError, setWebError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const stateRef = useRef(appState);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background') {
        backgroundAtRef.current = Date.now();
        return;
      }
      if (nextState !== 'active' || backgroundAtRef.current === null) return;
      const backgroundMs = Date.now() - backgroundAtRef.current;
      backgroundAtRef.current = null;
      if (backgroundMs < 1500) return;
      webViewRef.current?.injectJavaScript(
        `window.dispatchEvent(new CustomEvent('slotgrid:app-resume',{detail:{backgroundMs:${backgroundMs}}})); true;`,
      );
    });
    return () => subscription.remove();
  }, []);
  const synchronizeMobileV2 = async (authorization?: { expectedRevision: number; allowL2Samples: boolean; allowL3Memory: boolean }) => {
    const credentials = await loadCredentials();
    if (!credentials) throw new Error('连接电脑后可同步 V2 数据。');
    const summary = await synchronizeStoredV2(createSyncV2Api(credentials), credentials, authorization ? { authorization } : {});
    await stateRef.current.refreshV2BusinessState();
    await stateRef.current.refreshLocalState();
    return summary;
  };
  const dateBlockVersions = useRef(new Map<string, number>());
  const stateSyncSequence = useRef(0);
  const insetsRef = useRef(insets);

  const loadTodayHabitState = useCallback(async (s = stateRef.current, date = localIsoDate()) => {
    const campusId = s.activeCampusV2.id;
    const store = await createSyncV2StorageBridge();
    const [localRules, localInstances] = await Promise.all([
      store.listEntities('habit_rule'), store.listEntities('habit_instance', campusId),
    ]);
    let rules = localRules.filter((rule) => !rule.campusId || rule.campusId === campusId);
    let instances = localInstances;
    const credentials = await loadCredentials().catch(() => null);
    if (credentials) {
      try {
        const response = await listHabitRulesV2(credentials, campusId);
        const desktopRules = await mergeHabitRuleRecords(store, response.items ?? [], localRules, campusId);
        const rollKey = `${campusId}:${date}`;
        if (desktopRules.length && !rolledHabitDatesRef.current.has(rollKey)) {
          await rollHabitInstancesV2(credentials, { campusId, date, days: 1 });
          rolledHabitDatesRef.current.add(rollKey);
        }
        const desktopInstances = (await Promise.all(desktopRules.map((rule) =>
          typeof rule.id === 'string' ? listHabitInstancesV2(credentials, rule.id, date).then((value) => value.items ?? []) : Promise.resolve([]),
        ))).flat();
        const instanceMap = new Map([...localInstances, ...desktopInstances]
          .map((instance) => [`${String(instance.ruleId)}:${String(instance.date)}`, instance]));
        rules = desktopRules;
        instances = [...instanceMap.values()];
      } catch {
        // Cached V2 habit entities remain usable while the paired computer is offline.
      }
    }
    return buildTodayHabitEntries(s.eventsV2, rules, instances, date, campusId);
  }, []);

  const loadHabitRules = useCallback(async (campusId = stateRef.current.activeCampusV2.id) => {
    const store = await createSyncV2StorageBridge();
    const localRules = await store.listEntities('habit_rule');
    const credentials = await loadCredentials().catch(() => null);
    if (!credentials) return localRules.filter((rule) => !rule.campusId || rule.campusId === campusId);
    try {
      const remoteRules = (await listHabitRulesV2(credentials, campusId)).items ?? [];
      return mergeHabitRuleRecords(store, remoteRules, localRules, campusId);
    } catch {
      return localRules.filter((rule) => !rule.campusId || rule.campusId === campusId);
    }
  }, []);

  const loadHabitPlanningInstances = useCallback(async (campusId: string, date: string,
    rules: Array<Record<string, unknown>>) => {
    const store = await createSyncV2StorageBridge();
    const local = await store.listEntities('habit_instance', campusId);
    const credentials = await loadCredentials().catch(() => null);
    if (!credentials) return local;
    const dates = Array.from({ length: 7 }, (_, index) => addLocalDays(date, index));
    const remote = (await Promise.all(rules.flatMap((rule) => typeof rule.id === 'string'
      ? dates.map((day) => listHabitInstancesV2(credentials, rule.id as string, day)
        .then((response) => response.items ?? []).catch(() => [])) : []))).flat();
    const instances = new Map<string, Record<string, unknown>>();
    for (const instance of [...local, ...remote]) {
      const key = `${String(instance.ruleId)}:${String(instance.date)}`;
      const current = instances.get(key);
      const candidateAt = typeof instance.updatedAt === 'string' ? Date.parse(instance.updatedAt) : -1;
      const currentAt = typeof current?.updatedAt === 'string' ? Date.parse(current.updatedAt) : -1;
      if (!current || candidateAt >= currentAt) instances.set(key, instance);
    }
    return [...instances.values()];
  }, []);

  useLayoutEffect(() => {
    stateRef.current = appState;
    insetsRef.current = insets;
  }, [appState, insets]);

  useLayoutEffect(() => {
    scheduleRequest.current = null;
    schedulePreview.current = null;
    scheduleFile.current = null;
  }, [appState.activeCampusV2.id, appState.backupRestoreRevision, reloadNonce]);

  const postToWeb = useCallback((message: BridgeResponse | BridgePushEvent) => {
    if (!webViewRef.current) return;
    const raw = JSON.stringify(message);
    webViewRef.current.injectJavaScript(
      `window.__SLOTGRID_ON_NATIVE__ && window.__SLOTGRID_ON_NATIVE__(${escapeForInjectedJs(raw)}); true;`,
    );
  }, []);

  const refreshPlannerWebState = useCallback(async () => {
    await stateRef.current.refreshV2BusinessState();
    await stateRef.current.refreshLocalState();
    const [events, scheduledBlocks, todayHabits, habitRules] = await Promise.all([
      listSavedEvents(), listDateBlocks(), loadTodayHabitState(), loadHabitRules(),
    ]);
    postToWeb({ kind: 'event', name: 'state-sync', payload: {
      sequence: ++stateSyncSequence.current, events, eventsInitialized: true, scheduledBlocks, todayHabits, habitRules,
    } });
    return { events, scheduledBlocks, allEvents: events, allBlocks: scheduledBlocks, todayHabits, habitRules };
  }, [loadHabitRules, loadTodayHabitState, postToWeb]);

  const dispatchLiveAction = useCallback((payload: LiveScheduleActionEvent) => {
    if (!webReadyRef.current) {
      pendingLiveActionRef.current = payload;
      return;
    }
    postToWeb({ kind: 'event', name: 'live-schedule-action', payload });
  }, [postToWeb]);

  useEffect(() => {
    const subscription = addLiveScheduleActionListener(dispatchLiveAction);
    return () => subscription.remove();
  }, [dispatchLiveAction]);

  const buildBootstrapPayload = useCallback(async () => {
    const s = stateRef.current;
    const [llmConfig, uiSnapshot] = await Promise.all([
      loadLlmProviderConfig().catch(() => ({
        baseUrl: 'https://api.deepseek.com/chat/completions',
        model: DEFAULT_MODEL,
        hasApiKey: false,
      })),
      loadDraft<Record<string, unknown>>(WEBVIEW_SNAPSHOT_KEY).catch(() => null),
    ]);
    const [deletedBuiltinPhrases, v2Store, planPresets] = await Promise.all([
      listDeletedBuiltinPhrases(), createSyncV2StorageBridge(), listPresetPhraseRecords('lazy'),
    ]);
    const [v2Conflicts, runSummaries, policyVersions, deviceAppliedRevisions, syncAuthorization] = await Promise.all([
      v2Store.listConflicts(), v2Store.listRunSummaries(), v2Store.listPolicyVersions(),
      v2Store.getDeviceAppliedRevisions(), v2Store.getAuthorization(),
    ]);

    return serializeBridgeState({
      appVersion: APP_VERSION,
      platform: Platform.OS === 'ios' ? 'ios' : Platform.OS === 'web' ? 'web' : 'android',
      safeArea: { top: insetsRef.current.top, bottom: insetsRef.current.bottom },
      prefs: s.prefsV2,
      restRules: s.restRules,
      campuses: s.campusesV2,
      mobilityProfiles: s.mobilityProfiles,
      courseCatalog: s.courseCatalog,
      dayOverrides: s.dayOverrides,
      events: s.eventsV2,
      eventsInitialized: s.eventsInitialized,
      scheduledBlocks: s.scheduledBlocks,
      todayHabits: await loadTodayHabitState(s),
      habitRules: await loadHabitRules(s.activeCampusV2.id),
      lastUndoEntry: s.scheduleUndoLog.find((entry) => !entry.undone) ?? null,
      l3Memories: s.l3Memories,
      evolutionProposals: s.evolutionProposals,
      episodicSampleCount: s.episodicSampleCount,
      sampleSummary: s.episodicSampleSummary,
      customPhrases: s.customPhrases,
      planPresets,
      deletedBuiltinPhrases,
      v2Conflicts,
      runSummaries,
      policyVersions,
      deviceAppliedRevisions,
      syncAuthorization,
      offlineReminders: s.offlineReminders,
      llm: llmConfig,
      sync: {
        status: s.syncStatus,
        error: s.syncError,
        conflictCount: s.conflictCount,
      },
      uiSnapshot,
    });
  }, [loadHabitRules, loadTodayHabitState]);

  // 安全区变化时实时推送给 WebView
  useEffect(() => {
    if (!webReadyRef.current) return;
    postToWeb({
      kind: 'event',
      name: 'safe-area',
      payload: { top: Math.round(insets.top), bottom: Math.round(insets.bottom) },
    });
  }, [insets.bottom, insets.top, postToWeb]);

  // USB 直连同步状态或提醒/记忆/排程/档案变化时向 WebView 同步增量状态
  useEffect(() => {
    if (!webReadyRef.current) return;
    const restored = lastRestoreRevision.current !== appState.backupRestoreRevision;
    lastRestoreRevision.current = appState.backupRestoreRevision;
    postToWeb({
      kind: 'event',
      name: 'state-sync',
      payload: {
        restored,
        sequence: ++stateSyncSequence.current,
        restRules: appState.restRules,
        dayOverrides: appState.dayOverrides,
        sync: {
          status: appState.syncStatus,
          error: appState.syncError,
          conflictCount: appState.conflictCount,
        },
        campuses: appState.campusesV2,
        activeCampusId: appState.activeCampusV2.id,
        mobilityProfiles: appState.mobilityProfiles,
        activeMobilityId: appState.activeMobilityProfile.id,
        courseCatalog: appState.courseCatalog,
        events: appState.eventsV2,
        eventsInitialized: appState.eventsInitialized,
        scheduledBlocks: appState.scheduledBlocks,
        lastUndoEntry: appState.scheduleUndoLog.find((entry) => !entry.undone) ?? null,
        offlineReminders: appState.offlineReminders,
        prefs: appState.prefsV2,
        liveScheduleSnapshot: appState.liveScheduleSnapshot,
        l3Memories: appState.l3Memories,
        l3Budget: summarizeL3Budget(appState.l3Memories),
        evolutionProposals: appState.evolutionProposals,
        episodicSampleCount: appState.episodicSampleCount,
        sampleSummary: appState.episodicSampleSummary,
      },
    });
  }, [
    appState.activeCampusV2.id,
    appState.backupRestoreRevision,
    appState.dayOverrides,
    appState.restRules,
    appState.activeMobilityProfile.id,
    appState.campusesV2,
    appState.conflictCount,
    appState.courseCatalog,
    appState.episodicSampleCount,
    appState.episodicSampleSummary,
    appState.eventsInitialized,
    appState.eventsV2,
    appState.evolutionProposals,
    appState.l3Memories,
    appState.mobilityProfiles,
    appState.offlineReminders,
    appState.prefsV2,
    appState.liveScheduleSnapshot,
    appState.scheduledBlocks,
    appState.scheduleUndoLog,
    appState.syncError,
    appState.syncStatus,
    postToWeb,
  ]);

  useEffect(() => {
    if (!webReadyRef.current) return;
    let active = true;
    void loadTodayHabitState(appState).then((todayHabits) => {
      if (active) postToWeb({ kind: 'event', name: 'state-sync', payload: {
        sequence: ++stateSyncSequence.current, todayHabits,
      } });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [appState.activeCampusV2.id, appState.backupRestoreRevision, appState.eventsV2, loadTodayHabitState, postToWeb]);

  // Android 系统返回键优先交由 WebView 内的弹层/子页/主 Tab 处理
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!webReadyRef.current || !canHandleBackRef.current) return false;
      postToWeb({ kind: 'event', name: 'native-back' });
      return true;
    });
    return () => subscription.remove();
  }, [postToWeb]);

  const scheduleFileOptions = useCallback((termStartOverride?: string, periodsOverride?: unknown) => {
    const s = stateRef.current;
    const validOverridePeriods: [number, number][] = Array.isArray(periodsOverride)
      ? periodsOverride
        .filter((pair): pair is [number, number] => Array.isArray(pair) && pair.length >= 2
          && typeof pair[0] === 'number' && typeof pair[1] === 'number'
          && Number.isFinite(pair[0]) && Number.isFinite(pair[1]) && pair[1] > pair[0])
        .map(([start, end]) => [Math.trunc(start), Math.trunc(end)])
      : [];
    const periodPairs = validOverridePeriods.length ? validOverridePeriods
      : effectivePeriodPairs(s.activeCampusV2.periodSchedule, s.prefsV2.season, s.prefsV2.periodShiftMin);
    const normalizedOverride = /^\d{4}-\d{2}-\d{2}$/.test(termStartOverride ?? '') ? termStartOverride! : '';
    return {
      termStart: normalizedOverride || s.draft.scheduleValidFrom || mondayIsoDate(),
      templateId: s.activeCampusV2.periodSchedule.id,
      periods: periodPairs,
      catalog: s.courseCatalog,
      buildings: s.activeCampusV2.nodes,
      allowUnmapped: true,
    };
  }, []);

  const previewCachedScheduleFile = useCallback(async (file: CachedScheduleFile, mode?: 'ai' | 'local') => {
    const { campusId, requestSeq } = file;
    const s = stateRef.current;
    const options = scheduleFileOptions(file.termStart, file.periods);
    const parsed = await parseScheduleFileForPreview(file, options, {
      mode,
      isConfigured: async () => (await loadLlmProviderConfig()).hasApiKey,
      parse: (text) => parseScheduleWithAi(text, options, s),
    });
    const current = stateRef.current;
    if (scheduleFile.current !== file || current.activeCampusV2.id !== campusId) return { canceled: true, campusId, requestSeq };
    const { courses, unmapped, conflicts, parserMode, displayName, detectedFormat } = parsed;
    schedulePreview.current = { campusId, requestSeq, courses, periodSchedule: parserMode === 'ai' ? parsed.periodSchedule : undefined };
    return {
      canceled: false,
      campusId, requestSeq, existingCount: current.courseCatalog.length,
      filename: displayName, detectedFormat, parserMode, courses, unmapped, conflicts,
      ...(parserMode === 'ai' ? { detectedPeriodSchedule: parsed.detectedPeriodSchedule, truncated: file.truncated } : { fallbackReason: parsed.fallbackReason }),
    };
  }, [scheduleFileOptions]);

  const handlers = useMemo<SlotgridBridgeHandlers>(() => ({
    bootstrap: async () => {
      webReadyRef.current = true;
      const pendingAction = pendingLiveActionRef.current;
      pendingLiveActionRef.current = null;
      if (pendingAction) dispatchLiveAction(pendingAction);
      return buildBootstrapPayload();
    },

    dispatchAgentCommand: async (params) => {
      const s = stateRef.current;
      const text = asString(params.text).trim();
      if (!text) throw new Error('请输入一条任务、习惯或排程指令。');
      const date = asString(params.date) || localIsoDate();
      if (!isLocalDate(date) || date < localIsoDate()) throw new Error('请选择今天或之后的有效日期。');
      const pressure = params.pressure === 'relaxed' || params.pressure === 'balanced' || params.pressure === 'sprint'
        ? params.pressure : s.restRules.pressure;
      const campusId = s.activeCampusV2.id;
      const nowDate = new Date();
      const command = { text, date, pressure, campusId,
        ...(date === localIsoDate(nowDate) ? { nowMin: localNowMin(nowDate) } : {}) } as const;
      const planningState = { ...s, restRules: applyPlannerL3Preferences({ ...s.restRules, pressure }, s.l3Memories) };
      const runtime: MobileAgentRuntimeContext = {
        campus: s.activeCampusV2,
        events: s.eventsV2.filter((event) => !event.campusId || event.campusId === campusId),
        blocks: s.scheduledBlocks.filter((block) => !block.campusId || block.campusId === campusId),
        gaps: Array.from({ length: 7 }, (_, index) => plannerGapsForDate(
          planningState, addLocalDays(date, index), new Date(),
        )).flat(),
        restRules: planningState.restRules,
        todayHabits: await loadTodayHabitState(s, date),
        habitRules: await loadHabitRules(campusId),
      };
      runtime.habitInstances = await loadHabitPlanningInstances(campusId, date, runtime.habitRules ?? []);
      const result = await dispatchMobileAgentCommand(command, runtime, async (input, onStage) => {
        const credentials = await loadCredentials();
        if (!credentials) return null;
        return dispatchDesktopAgentWithProgress(credentials, input, onStage);
      }, async () => (await loadLlmProviderConfig()).hasApiKey, (stageEvent) => {
        postToWeb({ kind: 'event', name: 'agent-stage', payload: stageEvent });
      });
      mobileAgentDraftRef.current = result.source === 'desktop_gateway' ? null : {
        result, campusId, date,
        events: result.preview.events.filter(isPlainRecord) as unknown as UnifiedEvent[],
        blocks: result.preview.blocks.filter(isPlainRecord) as unknown as ScheduledBlock[],
        habitRules: result.preview.habitRules.filter(isPlainRecord),
        habitInstances: result.preview.habitInstances.filter(isPlainRecord),
        skipInstance: isPlainRecord(result.preview.skipInstance) ? result.preview.skipInstance : null,
        replaceBlockIds: Array.isArray(result.preview.replaceBlockIds)
          ? result.preview.replaceBlockIds.filter((id): id is string => typeof id === 'string')
          : [],
        deletePreview: result.preview.deletePreview,
      };
      return result;
    },

    createManualHabit: async (params) => {
      const title = asString(params.title).trim();
      const durationMin = Math.max(5, Math.min(480, Math.trunc(Number(params.durationMin) || 30)));
      if (!title) throw new Error('请填写习惯名称。');
      const campusId = stateRef.current.activeCampusV2.id;
      const date = localIsoDate();
      const frequency = params.frequency === 'weekly' ? 'weekly' : 'daily';
      const weekdays = frequency === 'weekly' ? [new Date(`${date}T12:00:00`).getDay() || 7] : [1, 2, 3, 4, 5, 6, 7];
      const ruleId = Crypto.randomUUID();
      const now = new Date().toISOString();
      const rule = { id: ruleId, campusId, title, durationMin, frequency, weekdays,
        timePreference: ['morning', 'afternoon', 'evening'].includes(asString(params.timePreference)) ? params.timePreference : 'any',
        fixedTime: false, exceptions: [], startDate: date, endDate: null, status: 'active', source: 'mobile', createdAt: now, updatedAt: now };
      const app = stateRef.current;
      const gaps = Array.from({ length: 7 }, (_, index) => plannerGapsForDate(app, addLocalDays(date, index), new Date())).flat();
      const instances = await loadHabitPlanningInstances(campusId, date, [rule]);
      const expansion = expandHabitRulesForWeek({ rules: [rule], events: app.eventsV2,
        blocks: app.scheduledBlocks, gaps, instances, startDate: date, campusId, restRules: app.restRules });
      const [beforeRules, beforeInstances] = await Promise.all([
        loadHabitRules(campusId), loadHabitPlanningInstances(campusId, date, [rule]),
      ]);
      const saved = await applyPlannedBatch({ campusId, events: expansion.events, blocks: expansion.blocks, habitRules: [rule], habitInstances: expansion.instances, label: `手动习惯 · ${title}` });
      localAgentUndoRef.current = { opId: saved.undoEntry.opId, campusId, eventIds: expansion.events.map((event) => event.id), beforeRules, beforeInstances,
        restoreEvents: [],
        restoreBlocks: [],
        ruleIds: [ruleId], instanceIds: expansion.instances.map((instance) => asString(instance.id)).filter(Boolean) };
      await stateRef.current.refreshScheduleDataV2();
      return { ...(await refreshPlannerWebState()), undoEntry: saved.undoEntry };
    },

    setHabitRuleStatus: async (params) => {
      const id = asString(params.ruleId).trim();
      if (!id) throw new Error('习惯规则 ID 不能为空。');
      const store = await createSyncV2StorageBridge();
      const campusId = stateRef.current.activeCampusV2.id;
      const [loadedRules, todayHabits] = await Promise.all([
        loadHabitRules(campusId), loadTodayHabitState(stateRef.current),
      ]);
      const todayHabit = todayHabits.find((habit) => habit.ruleId === id);
      const rule = loadedRules.find((item) => item.id === id) ?? {
        id, campusId, title: todayHabit?.title ?? '', durationMin: todayHabit?.durationMin ?? 30,
        weekdays: [new Date(`${localIsoDate()}T12:00:00`).getDay() || 7],
        timePreference: 'any', exceptions: [], status: 'active', source: 'mobile',
      };
      const deleted = params.action === 'delete';
      const updatedAt = new Date().toISOString();
      const ruleCampusId = typeof rule.campusId === 'string' ? rule.campusId : campusId;
      await store.enqueueChange({ entityType: 'habit_rule', entityId: id, campusId: ruleCampusId,
        payload: deleted ? null : { ...rule, campusId: ruleCampusId, status: 'paused', updatedAt }, deleted,
        updatedAt });
      const today = localIsoDate();
      const instances = await loadHabitPlanningInstances(campusId, today, [rule]);
      const localInstances = await store.listEntities('habit_instance');
      const affectedInstances = new Map([...localInstances, ...instances]
        .filter((instance) => instance.ruleId === id && (deleted
          || (instance.status === 'planned' && typeof instance.date === 'string' && instance.date >= today)))
        .map((instance) => [String(instance.id), instance]));
      if (deleted) for (const instance of affectedInstances.values()) {
        await store.enqueueChange({ entityType: 'habit_instance', entityId: String(instance.id),
          campusId: typeof instance.campusId === 'string' ? instance.campusId : campusId,
          payload: null, deleted: true, updatedAt });
      }
      await stateRef.current.refreshScheduleDataV2();
      const savedEvents = await listSavedEvents();
      const habitEventIds = new Set(savedEvents.filter((event) => event.category === 'habit'
        && (event.id === id || event.id === `habit:${id}` || event.sourceRef === `habit-rule:${id}`))
        .map((event) => event.id));
      const futureBlocks = (await listDateBlocks()).filter((block) => block.date >= today
        && block.status !== 'done' && (block.ruleId === id || habitEventIds.has(block.eventId)));
      for (const block of futureBlocks) await stateRef.current.removeScheduledBlockV2(block.id);
      if (deleted) for (const eventId of habitEventIds) await deleteHabitScheduleEvent(eventId);
      await stateRef.current.refreshScheduleDataV2();
      await synchronizeMobileV2().catch(() => undefined);
      return refreshPlannerWebState();
    },

    confirmAgentDispatch: async (params) => {
      const runId = asString(params.runId).trim();
      const desktopDraft = mobileAgentDraftRef.current;
      if (runId) {
        const credentials = await loadCredentials();
        if (!credentials) throw new Error('电脑端连接已失效，请重新连接后确认。');
        const committed = await confirmAgentDispatchV2(credentials, runId);
        mobileAgentDraftRef.current = null;
        const syncError = await synchronizeMobileV2().then(() => '')
          .catch((error) => error instanceof Error ? error.message : 'V2 同步暂不可用');
        const refreshed = await refreshPlannerWebState();
        return { desktop: true, batchId: asString(committed.batchId), run: committed.run,
          syncError, ...refreshed };
      }
      if (!desktopDraft) throw new Error('当前预览已失效，请重新生成。');
      if (desktopDraft.campusId !== stateRef.current.activeCampusV2.id) throw new Error('校区已切换，请重新生成预览。');
      if (desktopDraft.date < localIsoDate()) throw new Error('预览日期已过，请重新生成。');
      if (!desktopDraft.result.audit.passed || !desktopDraft.result.preview.needsConfirm) {
        throw new Error('当前结果未通过审计或没有可确认的变更。');
      }
      const current = stateRef.current;
      const replaced = new Set(desktopDraft.replaceBlockIds);
      const currentBlocks = current.scheduledBlocks.filter((block) => block.status !== 'bumped'
        && (!block.campusId || block.campusId === desktopDraft.campusId));
      if (desktopDraft.replaceBlockIds.some((id) => !currentBlocks.some((block) => block.id === id && block.status === 'placed'))) {
        throw new Error('待调整积木已变化，请重新生成预览。');
      }
      const previewDates = [...new Set(desktopDraft.blocks.map((block) => block.date))];
      const currentGaps = previewDates.flatMap((date) => plannerGapsForDate(current, date, new Date()));
      const gapById = new Map(currentGaps.map((gap) => [gap.id, gap]));
      const eventById = new Map([...current.eventsV2, ...desktopDraft.events].map((event) => [event.id, event]));
      const plannedMinutes = new Map<string, number>();
      for (const block of desktopDraft.blocks) {
        const event = eventById.get(block.eventId);
        const gap = gapById.get(block.gapId);
        if (!event || !gap || gap.date !== block.date || block.startMin < gap.startMin || block.endMin > gap.endMin
          || block.endMin <= block.startMin) {
          throw new Error('课表空窗或任务时长已变化，请重新生成排程预览。');
        }
        plannedMinutes.set(block.eventId, (plannedMinutes.get(block.eventId) ?? 0) + block.endMin - block.startMin);
      }
      for (const [eventId, minutes] of plannedMinutes) {
        const event = eventById.get(eventId)!;
        const alreadyScheduled = currentBlocks.filter((block) => block.eventId === eventId && !replaced.has(block.id))
          .reduce((sum, block) => sum + Math.max(0, block.endMin - block.startMin), 0);
        if (alreadyScheduled + minutes > event.durationMin) {
          throw new Error('任务时长或现有排程已变化，请重新生成预览。');
        }
      }
      if (!desktopDraft.skipInstance) {
        const audit = auditPlannerBlocks([...current.eventsV2, ...desktopDraft.events], desktopDraft.blocks,
          current.restRules, currentBlocks.filter((block) => !replaced.has(block.id)));
        enforcePlannerAudit({ ddlLocked: audit.ddlLocked, issues: audit.issues });
      }
      const [beforeRules, beforeInstances] = await Promise.all([
        loadHabitRules(desktopDraft.campusId),
        loadHabitPlanningInstances(desktopDraft.campusId, desktopDraft.date, desktopDraft.habitRules),
      ]);
      const saved = await applyPlannedBatch({
        campusId: desktopDraft.campusId,
        events: desktopDraft.events,
        blocks: desktopDraft.blocks,
        habitRules: desktopDraft.habitRules,
        habitInstances: desktopDraft.habitInstances,
        skipInstance: desktopDraft.skipInstance,
        replaceBlockIds: desktopDraft.replaceBlockIds,
        deletePreview: desktopDraft.deletePreview,
        label: desktopDraft.result.rationale || `智能体排程 · ${desktopDraft.date}`,
      });
      await current.refreshScheduleDataV2();
      const deletedHabitRuleIds = new Set(((desktopDraft.deletePreview?.items as {
        habit_rules?: Array<{ id?: string }>;
      } | undefined)?.habit_rules ?? []).map(item => asString(item.id)).filter(Boolean));
      localAgentUndoRef.current = {
        opId: saved.undoEntry.opId, campusId: desktopDraft.campusId,
        eventIds: desktopDraft.deletePreview ? [] : desktopDraft.events
          .filter((event) => !current.eventsV2.some((existing) => existing.id === event.id))
          .map((event) => event.id),
        restoreEvents: desktopDraft.deletePreview
          ? current.eventsV2.filter(event => (desktopDraft.deletePreview?.items as { events?: Array<{ id?: string }> } | undefined)?.events?.some(item => item.id === event.id))
          : [],
        restoreBlocks: saved.undoEntry.beforeBlocks,
        beforeRules, beforeInstances,
        ruleIds: [...new Set([...desktopDraft.habitRules.map((rule) => asString(rule.id)),
          ...((desktopDraft.deletePreview?.items as { habit_rules?: Array<{ id?: string }> } | undefined)?.habit_rules ?? []).map(item => asString(item.id))].filter(Boolean))],
        instanceIds: [...new Set([
          ...desktopDraft.habitInstances, ...(desktopDraft.skipInstance ? [desktopDraft.skipInstance] : []),
          ...(desktopDraft.deletePreview?.action === 'pause' ? []
            : beforeInstances.filter(instance => deletedHabitRuleIds.has(asString(instance.ruleId)))),
        ].map((instance) => asString(instance.id)).filter(Boolean))],
      };
      mobileAgentDraftRef.current = null;
      const refreshed = await refreshPlannerWebState();
      return { desktop: false, ...saved, ...refreshed };
    },

    cancelAgentDispatch: async () => {
      mobileAgentDraftRef.current = null;
      return { canceled: true };
    },

    undoLastPlanBatch: async (params) => {
      const batchId = asString(params.batchId).trim();
      if (batchId) {
        const credentials = await loadCredentials();
        if (!credentials) throw new Error('电脑端连接已失效，无法撤回本批变更。');
        const result = await undoPlanBatchV2(credentials, batchId);
        await synchronizeMobileV2().catch(() => undefined);
        const refreshed = await refreshPlannerWebState();
        return { desktop: true, ...result, ...refreshed };
      }
      const undo = localAgentUndoRef.current;
      const requestedOpId = asString(params.opId).trim();
      if (!undo || (requestedOpId && undo.opId !== requestedOpId)) throw new Error('本机没有这笔可撤回的智能体排程。');
      if (undo.campusId !== stateRef.current.activeCampusV2.id) throw new Error('请切回原校区后撤回本批变更。');
      const undone = await stateRef.current.undoScheduleOpV2(undo.opId);
      for (const id of undo.eventIds) await stateRef.current.deleteEventV2(id);
      for (const event of undo.restoreEvents) await stateRef.current.upsertEventV2(event);
      const store = await createSyncV2StorageBridge();
      const oldRules = new Map(undo.beforeRules.map((item) => [asString(item.id), item]));
      const oldInstances = new Map(undo.beforeInstances.map((item) => [asString(item.id), item]));
      const updatedAt = new Date().toISOString();
      for (const id of undo.ruleIds) {
        const previous = oldRules.get(id);
        await store.enqueueChange({ entityType: 'habit_rule', entityId: id, campusId: undo.campusId,
          payload: previous ?? null, deleted: !previous, updatedAt });
      }
      for (const id of undo.instanceIds) {
        const previous = oldInstances.get(id);
        await store.enqueueChange({ entityType: 'habit_instance', entityId: id, campusId: undo.campusId,
          payload: previous ?? null, deleted: !previous, updatedAt });
      }
      localAgentUndoRef.current = null;
      await stateRef.current.refreshScheduleDataV2();
      return { desktop: false, ...(await refreshPlannerWebState()) };
    },

    setTodayHabitStatus: async (params) => {
      const status = params.status === 'done' || params.status === 'skipped' ? params.status : null;
      const id = asString(params.id).trim();
      const ruleId = asString(params.ruleId).trim();
      const date = asString(params.date).trim();
      const campusId = asString(params.campusId).trim() || stateRef.current.activeCampusV2.id;
      if (!status || !id || !ruleId || !isLocalDate(date) || date !== localIsoDate()) {
        throw new Error('今日习惯状态请求无效，请刷新后重试。');
      }
      const source = asString(params.source);
      const instance = { id, ruleId, date, campusId, status, updatedAt: new Date().toISOString() };
      let desktopUpdated = false;
      const credentials = await loadCredentials().catch(() => null);
      if (credentials && source !== 'local_event') {
        try {
          await setHabitInstanceStatusV2(credentials, ruleId, date, status);
          desktopUpdated = true;
          await synchronizeMobileV2().catch(() => undefined);
        } catch {
          // Keep an offline V2 ledger entry so the status can sync after reconnecting.
        }
      }
      if (!desktopUpdated) {
        const store = await createSyncV2StorageBridge();
        await store.enqueueChange({ entityType: 'habit_instance', entityId: id, campusId,
          payload: instance, updatedAt: instance.updatedAt });
      }
      if (source === 'local_event' && status === 'done') {
        const event = stateRef.current.eventsV2.find((item) => item.id === ruleId);
        if (event) await stateRef.current.upsertEventV2({ ...event, lastCompletedDate: date, updatedAt: instance.updatedAt });
      }
      if (credentials && !desktopUpdated) await synchronizeMobileV2().catch(() => undefined);
      const dateBlocks = await listDateBlocks(date);
      const relatedBlocks = dateBlocks.filter((block) => block.ruleId === ruleId
        || block.eventId === `habit:${ruleId}` || block.eventId === ruleId);
      if (relatedBlocks.length) {
        const relatedIds = new Set(relatedBlocks.map((block) => block.id));
        const nextBlocks = status === 'skipped'
          ? dateBlocks.filter((block) => !relatedIds.has(block.id))
          : dateBlocks.map((block) => relatedIds.has(block.id)
            ? { ...block, status: 'done' as const, updatedAt: instance.updatedAt } : block);
        await stateRef.current.replaceScheduledBlocksForDateV2(date, nextBlocks);
      }
      const refreshed = await refreshPlannerWebState();
      return { desktop: desktopUpdated, instance, ...refreshed };
    },

    setPresetPhraseDeleted: async (params) => {
      const id = asString(params.id, asString(params.text));
      const items = await stateRef.current.setPresetPhraseDeleted(id, params.deleted !== false);
      return { deletedBuiltinPhrases: await listDeletedBuiltinPhrases(), items };
    },

    restoreDefaultPhrases: async (params) => {
      const kind = params.kind === 'incident' ? 'incident' : params.kind === 'lazy' ? 'lazy' : undefined;
      const items = await stateRef.current.restoreDefaultPhrases(kind);
      return { deletedBuiltinPhrases: await listDeletedBuiltinPhrases(), items };
    },

    listPresetPhrases: async (params) => {
      const kind: CustomPhraseKind = params.kind === 'incident' ? 'incident' : 'lazy';
      return { items: await listPresetPhraseRecords(kind) };
    },

    savePresetPhrase: async (params) => {
      const kind: CustomPhraseKind = params.kind === 'incident' ? 'incident' : 'lazy';
      const phrase = { kind, text: asString(params.text), ...(typeof params.id === 'string' ? { id: params.id } : {}) };
      const items = await stateRef.current.savePresetPhrase(phrase);
      const saved = items.find((item) => item.id === phrase.id || item.text === phrase.text);
      if (!saved) throw new Error('預設保存後未找到记录。');
      return { items, phrase: saved };
    },

    deletePresetPhrase: async (params) => {
      const id = asString(params.id);
      if (!id) throw new Error('预设 ID 无效。');
      const items = await stateRef.current.deletePresetPhrase(id);
      return { items, deletedBuiltinPhrases: await listDeletedBuiltinPhrases() };
    },

    previewNaturalPlanCommand: async (params) => {
      const s = stateRef.current;
      const parsed = parseNaturalPlanCommand(asString(params.text), s.activeCampusV2, s.eventsV2, new Date(), s.l3Memories);
      const campusId = s.activeCampusV2.id;
      const events = parsed.action === 'reorder_priority'
        ? parsed.orderConstraints.map((item) => {
          const event = s.eventsV2.find((candidate) => candidate.id === item.eventId)!;
          return { ...event, orderRank: item.orderRank, dependsOnPrevious: item.dependsOnPrevious, updatedAt: new Date().toISOString() };
        })
        : parsed.events.map((event) => ({ ...event, campusId }));
      const blocks: ScheduledBlock[] = [];
      const existing = [...s.scheduledBlocks];
      const startDate = localIsoDate();
      for (const event of events.filter((item) => parsed.action !== 'reorder_priority')) {
        if (event.recurrence && (event.category === 'cycle' || event.category === 'habit')) {
          const cycleOptions = { ...event.recurrence, startDate } as CycleWindowOptions;
          const gaps = Array.from({ length: cycleOptions.range === '3d' ? 3 : 7 }, (_, index) => plannerGapsForDate(s, addLocalDays(startDate, index), new Date())).flat();
          const slots = planMultiDayCycleWindows(event, cycleOptions, gaps, [...existing, ...blocks], s.restRules, s.activeCampusV2, s.l3Memories);
          for (const slot of slots) if (slot.selectedSlot) blocks.push({
            id: `natural-${event.id}-${slot.date}`, eventId: event.id, date: slot.date, gapId: slot.selectedSlot.gapId,
            startMin: slot.selectedSlot.startMin, endMin: slot.selectedSlot.endMin, partIndex: 1, partTotal: 1,
            status: 'placed', source: 'auto', campusId, updatedAt: new Date().toISOString(),
          });
        } else {
          const gaps = plannerGapsForDate(s, startDate, new Date());
          const result = autoScheduleEventsAntiBurnout([event], gaps, [...existing, ...blocks], s.restRules, s.l3Memories);
          blocks.push(...result.placedBlocks.map((block) => ({ ...block, campusId })));
        }
      }
      const replaceBlockIds: string[] = [];
      const label = parsed.action === 'reorder_priority' ? '口语优先级重排' : '一句话建任务';
      naturalPlanPreviewRef.current = { campusId, events, blocks, replaceBlockIds, label };
      return { action: parsed.action, events, blocks, orderConstraints: parsed.orderConstraints, cycleOptions: parsed.cycleOptions,
        redactedText: parsed.redactedText, auditIssues: [], summary: label };
    },

    applyNaturalPlanCommand: async () => {
      const draft = naturalPlanPreviewRef.current;
      if (!draft) throw new Error('当前预览已失效或已提交，请重新生成预览。');
      if (draft.campusId !== stateRef.current.activeCampusV2.id) throw new Error('校区已切换，请重新预览本批任务。');
      naturalPlanPreviewRef.current = null;
      const saved = await applyPlannedBatch(draft);
      await stateRef.current.refreshLocalState();
      await stateRef.current.refreshV2BusinessState();
      return { ...saved, allEvents: await listSavedEvents(), allBlocks: await listDateBlocks() };
    },

    previewCycleMultiDay: async (params) => {
      const s = stateRef.current;
      const event = s.eventsV2.find((item) => item.id === asString(params.eventId));
      if (!event || !['cycle', 'habit'].includes(event.category)) throw new Error('这项事件无法执行周期多日排程。');
      const raw = isPlainRecord(params.options) ? params.options : {};
      const range = ['3d', '7d', 'rest_of_week', 'weekdays'].includes(asString(raw.range)) ? asString(raw.range) as CycleWindowOptions['range'] : '7d';
      const startDate = asString(raw.startDate) || localIsoDate();
      const options: CycleWindowOptions = {
        range, startDate, timePref: ['morning', 'afternoon', 'evening'].includes(asString(raw.timePref)) ? raw.timePref as CycleWindowOptions['timePref'] : 'any',
        anchorSameTime: Boolean(raw.anchorSameTime), timesPerWeek: Number.isFinite(Number(raw.timesPerWeek)) ? Number(raw.timesPerWeek) : undefined,
        weekdays: Array.isArray(raw.weekdays) ? raw.weekdays.map(Number).filter((day) => day >= 1 && day <= 7) : undefined,
      };
      const dayCount = range === '3d' ? 3 : range === 'rest_of_week' ? 7 : 7;
      const gaps = Array.from({ length: dayCount }, (_, index) => plannerGapsForDate(s, addLocalDays(startDate, index), new Date())).flat();
      const slots = planMultiDayCycleWindows(event, options, gaps, s.scheduledBlocks, s.restRules, s.activeCampusV2, s.l3Memories);
      const selected = slots.filter((slot) => slot.selectedSlot);
      const replaceBlockIds = s.scheduledBlocks.filter((block) => block.eventId === event.id && block.date >= startDate
        && block.date <= addLocalDays(startDate, dayCount - 1) && block.source === 'auto' && block.status !== 'done').map((block) => block.id);
      const blocks = selected.map((slot) => ({
        id: `cycle-${event.id}-${slot.date}`, eventId: event.id, date: slot.date, gapId: slot.selectedSlot!.gapId,
        startMin: slot.selectedSlot!.startMin, endMin: slot.selectedSlot!.endMin, partIndex: 1, partTotal: 1,
        status: 'placed' as const, source: 'auto' as const, campusId: s.activeCampusV2.id, updatedAt: new Date().toISOString(),
      }));
      cyclePreviewRef.current = { eventId: event.id, campusId: s.activeCampusV2.id, blocks, replaceBlockIds, label: '周期多日一键落窗', slots };
      return { event, options, slots, existingBlocks: s.scheduledBlocks.filter((block) => block.eventId === event.id && block.date >= startDate) };
    },

    applyCycleMultiDay: async (params) => {
      const draft = cyclePreviewRef.current;
      if (!draft) throw new Error('当前预览已失效或已提交，请重新生成预览。');
      if (draft.eventId !== asString(params.eventId)) throw new Error('当前预览与所选事件不匹配，请重新生成预览。');
      if (draft.campusId !== stateRef.current.activeCampusV2.id) throw new Error('校区已切换，请重新预览本批任务。');
      const disabled = new Set(Array.isArray(params.disabledDates) ? params.disabledDates.map(String) : []);
      const chosen = new Map((Array.isArray(params.selectedSlots) ? params.selectedSlots : [])
        .filter(isPlainRecord).map((slot) => [asString(slot.date), slot]));
      const blocks = draft.slots.flatMap((slot) => {
        if (disabled.has(slot.date)) return [];
        const choice = chosen.get(slot.date) ?? slot.selectedSlot;
        if (!choice || typeof choice.gapId !== 'string' || !Number.isFinite(Number(choice.startMin)) || !Number.isFinite(Number(choice.endMin))) return [];
        return [{ id: `cycle-${draft.eventId}-${slot.date}`, eventId: draft.eventId, date: slot.date, gapId: choice.gapId,
          startMin: Number(choice.startMin), endMin: Number(choice.endMin), partIndex: 1, partTotal: 1,
          status: 'placed' as const, source: 'auto' as const, campusId: draft.campusId, updatedAt: new Date().toISOString() }];
      });
      cyclePreviewRef.current = null;
      const saved = await applyPlannedBatch({ ...draft, events: [], blocks });
      await stateRef.current.refreshLocalState();
      await stateRef.current.refreshV2BusinessState();
      return { ...saved, allEvents: await listSavedEvents(), allBlocks: await listDateBlocks() };
    },

    listV2Conflicts: async () => {
      const credentials = await loadCredentials();
      return credentials ? listConflictsV2(credentials) : { items: await (await createSyncV2StorageBridge()).listConflicts() };
    },
    listRunSummaries: async () => (await createSyncV2StorageBridge()).listRunSummaries(),
    listRunsV2: async (params) => {
      const credentials = await loadCredentials();
      if (!credentials) return { paired: false, items: [] };
      return listRunsV2(credentials, { campusId: asString(params.campusId), status: asString(params.status), limit: 50 });
    },
    getRunV2: async (params) => {
      const credentials = await loadCredentials();
      if (!credentials) throw new Error('连接电脑后可查看任务记录。');
      return getRunV2(credentials, asString(params.runId));
    },
    patchRunV2: async (params) => {
      const credentials = await loadCredentials();
      if (!credentials) throw new Error('连接电脑后可提交任务操作。');
      const result = await patchRunV2(credentials, asString(params.runId), {
        action: asString(params.action), expectedRevision: asNumber(params.expectedRevision, -1),
        ...(params.proposalIds ? { proposalIds: params.proposalIds } : {}),
        ...(params.choice ? { choice: params.choice } : {}),
      });
      if (params.action === 'confirm') {
        await synchronizeMobileV2().catch(() => undefined);
        await refreshPlannerWebState();
      }
      return result;
    },
    resolveConflictV2: async (params) => {
      const credentials = await loadCredentials();
      if (!credentials) throw new Error('连接电脑后可处理同步冲突。');
      const client = new PinnedSyncClient(credentials);
      let result: unknown;
      try {
        result = await client.request(`/api/v2/conflicts/${encodeURIComponent(asString(params.conflictId))}`, {
          method: 'PATCH', body: { expectedRevision: asNumber(params.expectedRevision, -1), choice: asString(params.choice), ...(params.mergedPayload !== undefined ? { mergedPayload: params.mergedPayload } : {}) },
        });
      } catch (error) {
        if (error && typeof error === 'object' && 'status' in error && error.status === 409) {
          throw new Error(`409 ${error instanceof Error ? error.message : '冲突内容已更新'}`);
        }
        throw error;
      }
      await synchronizeMobileV2();
      return result;
    },

    authorizeSyncV2: async (params) => {
      const store = await createSyncV2StorageBridge();
      const current = await store.getAuthorization();
      const allowL2Samples = typeof params.allowL2Samples === 'boolean' ? params.allowL2Samples : current.allowL2Samples;
      const allowL3Memory = typeof params.allowL3Memory === 'boolean' ? params.allowL3Memory : current.allowL3Memory;
      const summary = await synchronizeMobileV2({ expectedRevision: current.authorizationRevision, allowL2Samples, allowL3Memory });
      return { summary, authorization: await store.getAuthorization() };
    },

    syncUiSnapshot: async (params) => {
      const s = stateRef.current;
      const requirePeriodSave = params.requirePeriodSave === true;
      const requireCampusSave = requirePeriodSave || params.requireCampusSave === true;
      if (requireCampusSave && !isPlainRecord(params.campus)) throw new Error('缺少要保存的校区。');
      const snapshot = isPlainRecord(params.snapshot) ? params.snapshot : null;
      if (snapshot) {
        await saveDraft(WEBVIEW_SNAPSHOT_KEY, snapshot);
      }

      if (isPlainRecord(params.prefs)) {
        const patch: Partial<AppPrefsV2> = {};
        if (params.prefs.theme === 'day' || params.prefs.theme === 'night') patch.theme = params.prefs.theme;
        if (params.prefs.motion === 'full' || params.prefs.motion === 'calm' || params.prefs.motion === 'off') {
          patch.motion = params.prefs.motion;
        }
        if (typeof params.prefs.haptic === 'boolean') patch.haptic = params.prefs.haptic;
        if (typeof params.prefs.sound === 'boolean') patch.sound = params.prefs.sound;
        if (typeof params.prefs.notifications === 'boolean') patch.notifications = params.prefs.notifications;
        if (typeof params.prefs.liveReminderEnabled === 'boolean') patch.liveReminderEnabled = params.prefs.liveReminderEnabled;
        if (typeof params.prefs.autoClassView === 'boolean') patch.autoClassView = params.prefs.autoClassView;
        if (typeof params.prefs.floatingCapsuleEnabled === 'boolean') patch.floatingCapsuleEnabled = params.prefs.floatingCapsuleEnabled;
        if (params.prefs.mapView === '2d' || params.prefs.mapView === '2.5d') patch.mapView = params.prefs.mapView;
        if (params.prefs.season === 'summer' || params.prefs.season === 'winter') patch.season = params.prefs.season;
        if (typeof params.prefs.periodShiftMin === 'number') patch.periodShiftMin = Math.round(params.prefs.periodShiftMin);
        if (typeof params.prefs.minGapThresholdMin === 'number') patch.minGapThresholdMin = Math.round(params.prefs.minGapThresholdMin);
        const changedPrefs = Object.fromEntries(Object.entries(patch)
          .filter(([key, value]) => s.prefsV2[key as keyof AppPrefsV2] !== value)) as Partial<AppPrefsV2>;
        if (Object.keys(changedPrefs).length > 0) {
          await s.updatePrefsV2(changedPrefs).catch(() => undefined);
        }
      }

      if (isPlainRecord(params.restRules)) {
        const patch: Partial<RestRules> = {};
        if (params.restRules.pressure === 'relaxed' || params.restRules.pressure === 'balanced' || params.restRules.pressure === 'sprint') {
          patch.pressure = params.restRules.pressure;
        }
        if (typeof params.restRules.lunchStart === 'string') patch.lunchStart = params.restRules.lunchStart;
        if (typeof params.restRules.lunchEnd === 'string') patch.lunchEnd = params.restRules.lunchEnd;
        if (typeof params.restRules.quietStart === 'string') patch.quietStart = params.restRules.quietStart;
        if (typeof params.restRules.quietEnd === 'string') patch.quietEnd = params.restRules.quietEnd;
        if (typeof params.restRules.maxConsecutiveBlocks === 'number') {
          patch.maxConsecutiveBlocks = Math.max(1, Math.round(params.restRules.maxConsecutiveBlocks));
        }
        if (typeof params.restRules.maxChunkMin === 'number') patch.maxChunkMin = Math.max(1, Math.round(params.restRules.maxChunkMin));
        if (Array.isArray(params.restRules.weekdays)) patch.weekdays = params.restRules.weekdays.filter((day: unknown): day is number => typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6);
        const normalizedRestRules = normalizeRestRulesLunchV2({ ...s.restRules, ...patch });
        const changedRestRules = Object.fromEntries(Object.entries(normalizedRestRules)
          .filter(([key, value]) => s.restRules[key as keyof RestRules] !== value)) as Partial<RestRules>;
        if (Object.keys(changedRestRules).length > 0) {
          await s.updateRestRules(changedRestRules);
        }
      }

      if (isPlainRecord(params.campus)) {
        const rawCampus = params.campus;
        const campusId = asString(rawCampus.id);
        const existing = s.campusesV2.find((item) => item.id === campusId);
        if (requireCampusSave && (!existing || !Array.isArray(rawCampus.nodes)
          || !rawCampus.nodes.some(isPlainRecord) || !Array.isArray(rawCampus.edges))) {
          throw new Error('找不到有效的目标校区。');
        }
        // 仅允许更新已存在的活动校区路网，避免防抖快照将已删除校区复活
        if (existing && campusId && Array.isArray(rawCampus.nodes) && rawCampus.nodes.some(isPlainRecord) && Array.isArray(rawCampus.edges)) {
          const existingNodesById = new Map(existing.nodes.map((node) => [node.id, node]));
          const validNodes = rawCampus.nodes
            .filter(isPlainRecord)
            .map((node, index) => ({
              id: asString(node.id, 'node-' + (index + 1)),
              name: asString(node.name, '未命名建筑'),
              code: asString(node.code, `${({ teaching: 'ED', dorm: 'DM', library: 'LB', canteen: 'FD', depot: 'PK' } as Record<string, string>)[asString(node.kind)] || 'ED'}-01`),
              kind: (['teaching', 'dorm', 'library', 'canteen', 'depot'].includes(asString(node.kind))
                ? asString(node.kind)
                : 'teaching') as CampusProfileV2['nodes'][number]['kind'],
              x: Math.min(376, Math.max(24, Math.round(asNumber(node.x, 120)))),
              y: Math.min(196, Math.max(24, Math.round(asNumber(node.y, 110)))),
              w: Math.min(32, Math.max(8, Math.round(asNumber(node.w, 20)))),
              d: Math.min(23, Math.max(7, Math.round(asNumber(node.d, 14)))),
              h: Math.min(38, Math.max(7, Math.round(asNumber(node.h, 22)))),
              open: asString(node.open, '全天可达'),
              peakQueue: asString(node.peakQueue, '暂无记录'),
              ...(existingNodesById.get(asString(node.id))?.queueBuckets
                ? { queueBuckets: existingNodesById.get(asString(node.id))!.queueBuckets }
                : {}),
              aliases: Array.isArray(node.aliases) ? node.aliases.filter((a): a is string => typeof a === 'string') : [],
            }));
          const nodeSet = new Set(validNodes.map((n) => n.id));
          const closedSet = new Set(Array.isArray(params.closedEdges)
            ? params.closedEdges.filter((id): id is string => typeof id === 'string')
            : []);
          const validEdges = rawCampus.edges
            .filter(isPlainRecord)
            .filter((edge) => nodeSet.has(asString(edge.from)) && nodeSet.has(asString(edge.to)) && asString(edge.from) !== asString(edge.to))
            .map((edge) => {
              const normalized = normalizeSnapshotCampusEdge(edge);
              return closedSet.has(normalized.id) ? { ...normalized, attr: 'blocked' as const } : normalized;
            });
          const requestedStart = asString(rawCampus.origin, asString(rawCampus.defaultStartNodeId, existing.defaultStartNodeId));
          const requestedGoal = asString(rawCampus.defaultGoalNodeId, asString(rawCampus.destination, existing.defaultGoalNodeId));
          const defaultStart = nodeSet.has(requestedStart) ? requestedStart : '';
          const defaultGoal = nodeSet.has(requestedGoal)
            ? requestedGoal
            : validNodes.find((n) => n.kind === 'teaching')?.id ?? validNodes[0].id;
          const rawPeriodSchedule = isPlainRecord(rawCampus.periodSchedule) ? rawCampus.periodSchedule : null;
          const incomingPeriods = Array.isArray(rawPeriodSchedule?.periods)
            ? rawPeriodSchedule.periods
              .filter(isPlainRecord)
              .filter((period) => parseClock(asString(period.startTime)) !== null
                && parseClock(asString(period.endTime)) !== null
                && parseClock(asString(period.endTime))! > parseClock(asString(period.startTime))!)
              .map((period) => ({ startTime: asString(period.startTime), endTime: asString(period.endTime) }))
            : [];
          const incomingCounts = ['morningCount', 'afternoonCount', 'eveningCount'] as const;
          const validIncomingPeriods = incomingPeriods.length === (Array.isArray(rawPeriodSchedule?.periods) ? rawPeriodSchedule.periods.length : 0)
            && incomingPeriods.every((period, index) => index === 0
              || parseClock(period.startTime)! >= parseClock(incomingPeriods[index - 1].endTime)!);
          if (requirePeriodSave && (!validIncomingPeriods || !incomingPeriods.length)) {
            throw new Error('逐节时间须有效、递增且互不重叠。');
          }
          const periodSchedule = rawPeriodSchedule
            ? {
              id: asString(rawPeriodSchedule.id, existing.periodSchedule.id),
              name: asString(rawPeriodSchedule.name, existing.periodSchedule.name),
              periods: validIncomingPeriods && incomingPeriods.length ? incomingPeriods : existing.periodSchedule.periods,
              ...Object.fromEntries(incomingCounts.map((key) => {
                const value = rawPeriodSchedule[key];
                return [key, typeof value === 'number' && Number.isInteger(value) && value >= 0
                  ? value
                  : existing.periodSchedule[key]];
              }).filter(([, value]) => value !== undefined)),
              winterOffsetMin: typeof rawPeriodSchedule.winterOffsetMin === 'number'
                && Number.isInteger(rawPeriodSchedule.winterOffsetMin)
                && rawPeriodSchedule.winterOffsetMin >= 0
                && rawPeriodSchedule.winterOffsetMin <= 90
                ? rawPeriodSchedule.winterOffsetMin
                : existing.periodSchedule.winterOffsetMin,
            }
            : existing.periodSchedule;
          const rawPeriodConfig = isPlainRecord(rawCampus.periodConfig) ? rawCampus.periodConfig : null;
          const periodConfig = rawPeriodConfig
            && Number.isInteger(rawPeriodConfig.periodCount)
            && parseClock(asString(rawPeriodConfig.afternoonStart)) !== null
            && parseClock(asString(rawPeriodConfig.eveningStart)) !== null
            && rawPeriodConfig.detectedFromSource === true
            ? {
              periodCount: Number(rawPeriodConfig.periodCount),
              afternoonStart: asString(rawPeriodConfig.afternoonStart),
              eveningStart: asString(rawPeriodConfig.eveningStart),
              detectedFromSource: true,
            }
            : existing.periodConfig;

          const updatedCampus: CampusProfileV2 = {
            id: campusId,
            school: asString(rawCampus.school, existing.school),
            name: asString(rawCampus.name, existing.name),
            short: asString(rawCampus.short, existing.short),
            defaultStartNodeId: defaultStart,
            defaultGoalNodeId: defaultGoal,
            nodes: validNodes,
            edges: validEdges,
            periodSchedule,
            ...(periodConfig ? { periodConfig } : {}),
            builtin: existing.builtin,
            updatedAt: new Date().toISOString(),
          };
          const changed = updatedCampus.school !== existing.school
            || updatedCampus.name !== existing.name
            || updatedCampus.short !== existing.short
            || updatedCampus.defaultStartNodeId !== existing.defaultStartNodeId
            || updatedCampus.defaultGoalNodeId !== existing.defaultGoalNodeId
            || JSON.stringify(updatedCampus.nodes) !== JSON.stringify(existing.nodes)
            || JSON.stringify(updatedCampus.edges) !== JSON.stringify(existing.edges)
            || JSON.stringify(updatedCampus.periodSchedule) !== JSON.stringify(existing.periodSchedule)
            || JSON.stringify(updatedCampus.periodConfig) !== JSON.stringify(existing.periodConfig);
          if (changed) {
            const write = s.saveCampusV2(updatedCampus, { updateOnly: true });
            if (requireCampusSave) await write;
            else await write.catch(() => undefined);
          }
        }
        const firstMonday = isPlainRecord(rawCampus.schedule) ? asString(rawCampus.schedule.firstMonday) : '';
        if (/^\d{4}-\d{2}-\d{2}$/.test(firstMonday) && firstMonday !== s.draft.scheduleValidFrom) {
          s.updateDraft({ scheduleValidFrom: firstMonday });
        }
      }

      if (typeof params.activeMobilityId === 'string' && params.activeMobilityId) {
        if (s.activeMobilityProfile.id !== params.activeMobilityId
          && s.mobilityProfiles.some((item) => item.id === params.activeMobilityId)) {
          await s.selectMobilityProfile(params.activeMobilityId).catch(() => undefined);
        }
      }

      if (isPlainRecord(params.phrases)) {
        const kinds: Array<['incident' | 'suggest', CustomPhraseKind]> = [['incident', 'incident'], ['suggest', 'lazy']];
        for (const [webKey, nativeKind] of kinds) {
          const list = params.phrases[webKey];
          if (!Array.isArray(list)) continue;
          const texts = list.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
          const existingCustom = s.customPhrases.filter((p) => p.kind === nativeKind && !p.builtin);
          for (const text of texts) {
            if (!existingCustom.some((p) => p.text === text)) {
              await s.addCustomPhrase(nativeKind, text).catch(() => undefined);
            }
          }
          for (const phrase of existingCustom) {
            if (!texts.includes(phrase.text)) {
              await s.removeCustomPhrase(phrase.id).catch(() => undefined);
            }
          }
        }
      }

      return { saved: true };
    },

    haptic: (params) => {
      const kind = params.kind === 'confirm' || params.kind === 'warn' ? params.kind : 'tap';
      const enabled = typeof params.enabled === 'boolean' ? params.enabled : stateRef.current.prefsV2.haptic;
      triggerHaptic(kind, enabled);
      return { ok: true };
    },

    setTheme: async (params) => {
      const next = params.theme === 'night' ? 'night' : 'day';
      stateRef.current.setThemeMode(next);
      await stateRef.current.updatePrefsV2({ theme: next }).catch(() => undefined);
      return { theme: next };
    },

    requestNotifications: async () => {
      const s = stateRef.current;
      let granted = true;
      let blocked = false;
      if (Platform.OS === 'android' && Number(Platform.Version) >= 33) {
        const perm = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
        if (perm) {
          const result = await PermissionsAndroid.request(perm, {
            title: '允许课程与行程提醒',
            message: '授权后将在本机离线触发开课前与硬 DDL 提醒。',
            buttonPositive: '允许',
            buttonNegative: '暂不',
          });
          granted = result === PermissionsAndroid.RESULTS.GRANTED;
          blocked = result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN;
        }
      }
      await s.updatePrefsV2({ notifications: granted });
      const syncResult = await s.syncOfflineRemindersNow();
      return { granted, blocked, syncResult, reminders: s.offlineReminders };
    },

    openSystemSettings: async () => {
      await Linking.openSettings();
      return { opened: true };
    },

    syncReminders: async () => {
      const s = stateRef.current;
      const result = await s.syncOfflineRemindersNow();
      return { ...result, reminders: s.offlineReminders };
    },

    getLiveReminderStatus: async () => ({
      capabilities: await getLiveReminderCapabilitiesAsync(),
      snapshot: stateRef.current.liveScheduleSnapshot,
      prefs: stateRef.current.prefsV2,
    }),

    setLiveReminderConfig: async (params) => {
      const patch: Partial<AppPrefsV2> = {};
      if (typeof params.liveReminderEnabled === 'boolean') patch.liveReminderEnabled = params.liveReminderEnabled;
      if (typeof params.floatingCapsuleEnabled === 'boolean') patch.floatingCapsuleEnabled = params.floatingCapsuleEnabled;
      await stateRef.current.updatePrefsV2(patch);
      await stateRef.current.syncLiveScheduleNow(patch).catch(() => undefined);
      const capabilities = await getLiveReminderCapabilitiesAsync();
      if (patch.floatingCapsuleEnabled && !capabilities.overlayGranted) {
        await openOverlayPermissionSettingsAsync().catch(() => undefined);
      }
      return {
        capabilities,
        snapshot: stateRef.current.liveScheduleSnapshot,
        prefs: { ...stateRef.current.prefsV2, ...patch },
      };
    },

    openOverlayPermission: async () => {
      await openOverlayPermissionSettingsAsync();
      return { opened: true };
    },

    openPromotedSettings: async () => {
      await openPromotedNotificationSettingsAsync();
      return { opened: true };
    },

    syncFocusForLive: async (params) => {
      const rawFocus = params.focusSession;
      if (rawFocus === null || rawFocus === undefined) {
        stateRef.current.syncFocusForLive(null);
      } else if (isPlainRecord(rawFocus)
        && typeof rawFocus.eventId === 'string'
        && typeof rawFocus.title === 'string'
        && (rawFocus.status === 'running' || rawFocus.status === 'paused')) {
        stateRef.current.syncFocusForLive({
          eventId: rawFocus.eventId,
          title: rawFocus.title,
          status: rawFocus.status,
          startedAtMs: asNumber(rawFocus.startedAtMs),
          elapsedMs: asNumber(rawFocus.elapsedMs),
          plannedMin: Math.max(1, asNumber(rawFocus.plannedMin, 1)),
          extraMin: Math.max(0, asNumber(rawFocus.extraMin)),
        });
      }
      await stateRef.current.syncLiveScheduleNow().catch(() => undefined);
      return { accepted: true };
    },

    pickScheduleFile: async (params) => {
      const campusId = asString(params.targetCampusId);
      const requestSeq = asNumber(params.requestSeq, 0);
      if (campusId !== stateRef.current.activeCampusV2.id) throw new Error('校区已切换，请重试。');
      const request = {};
      scheduleRequest.current = request;
      schedulePreview.current = null;
      scheduleFile.current = null;
      const isCurrent = () => scheduleRequest.current === request && stateRef.current.activeCampusV2.id === campusId;
      const selection = await File.pickFileAsync({
        mimeTypes: [
          'text/csv',
          'text/comma-separated-values',
          'text/calendar',
          'text/plain',
          'application/json',
          'application/octet-stream',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          '*/*',
        ],
      });
      if (selection.canceled || !isCurrent()) return { canceled: true, campusId, requestSeq };
      const file = selection.result;
      const filename = file.name || 'schedule';
      const bytes = await file.bytes();
      if (!isCurrent()) return { canceled: true, campusId, requestSeq };
      const { kind, text, truncated } = extractScheduleFileTextForAi(filename, bytes);
      const cached = {
        campusId, requestSeq, filename, bytes, extractedText: text, kind, truncated,
        termStart: asString(params.termStart), periods: params.periods,
      };
      scheduleFile.current = cached;
      return previewCachedScheduleFile(cached, params.mode === 'local' ? 'local' : undefined);
    },

    reparseScheduleFile: async (params) => {
      const cached = scheduleFile.current;
      const campusId = asString(params.targetCampusId);
      const requestSeq = asNumber(params.requestSeq, 0);
      const mode = params.mode;
      if (!cached || cached.campusId !== campusId || campusId !== stateRef.current.activeCampusV2.id
        || !Number.isSafeInteger(requestSeq) || requestSeq <= cached.requestSeq || (mode !== 'ai' && mode !== 'local')) {
        throw new Error('课表文件预览已失效，请重新选择文件。');
      }
      const file = { ...cached, requestSeq };
      scheduleFile.current = file;
      schedulePreview.current = null;
      return previewCachedScheduleFile(file, mode);
    },

    importScheduleText: async (params) => {
      const request = {};
      scheduleRequest.current = request;
      schedulePreview.current = null;
      scheduleFile.current = null;
      const campusId = asString(params.targetCampusId);
      const requestSeq = asNumber(params.requestSeq, 0);
      if (campusId !== stateRef.current.activeCampusV2.id) throw new Error('校区已切换，请重试。');
      const text = asString(params.text).trim();
      const mode = params.mode === 'ai' ? 'ai' : 'local';
      if (!text) throw new Error('请先输入或粘贴课表文本。');
      const s = stateRef.current;
      const options = scheduleFileOptions(asString(params.termStart), params.periods);
      if (mode === 'ai') {
        const { periodSchedule, ...parsed } = await parseScheduleWithAi(text, options, s);
        const current = stateRef.current;
        if (scheduleRequest.current !== request || current.activeCampusV2.id !== campusId) return { canceled: true, campusId, requestSeq };
        schedulePreview.current = { campusId, requestSeq, courses: parsed.courses, periodSchedule };
        return { ...parsed, campusId, requestSeq, existingCount: current.courseCatalog.length };
      }
      const parsed = parseScheduleTextAuto('pasted-schedule', text, options);
      schedulePreview.current = { campusId, requestSeq, courses: parsed.courses };
      return {
        courses: parsed.courses,
        unmapped: parsed.unmapped,
        conflicts: parsed.conflicts,
        summary: `本机解析 ${parsed.courses.length} 门课程`,
        campusId, requestSeq, existingCount: s.courseCatalog.length,
      };
    },

    commitScheduleImport: async (params) => {
      const preview = schedulePreview.current;
      const s = stateRef.current;
      const mode = params.importMode;
      if (!preview || !preview.courses.length || preview.campusId !== params.targetCampusId
          || preview.requestSeq !== params.requestSeq || preview.campusId !== s.activeCampusV2.id
          || (mode !== 'merge' && mode !== 'replace')) throw new Error('课表预览已失效，请重新解析。');
      const isCurrent = () => schedulePreview.current === preview && stateRef.current.activeCampusV2.id === preview.campusId;
      const courses = await s.saveCourseCatalog(preview.courses, preview.campusId, {
        mode, isCurrent, requireEmpty: params.requireEmpty === true,
      });
      let appliedPeriodSchedule = false;
      if (preview.periodSchedule && isCurrent() && mode === 'replace') {
        const campus = stateRef.current.activeCampusV2;
        await s.saveCampusV2({ ...campus, periodSchedule: preview.periodSchedule, updatedAt: new Date().toISOString() },
          { updateOnly: true, isCurrent });
        appliedPeriodSchedule = true;
      }
      if (schedulePreview.current === preview) {
        schedulePreview.current = null;
        scheduleFile.current = null;
      }
      return { campusId: preview.campusId, requestSeq: preview.requestSeq, courses, appliedPeriodSchedule };
    },

    parsePeriodScheduleText: async (params) => {
      const text = asString(params.text).trim();
      const mode = params.mode;
      if (!text) throw new Error('请先粘贴学校作息时间表文本。');
      if (mode !== 'local' && mode !== 'ai') throw new Error('作息表识别模式无效。');
      const s = stateRef.current;
      const parsed = mode === 'local'
        ? parsePeriodScheduleTextLocal(text, s.activeCampusV2.name)
        : (await runPeriodScheduleAgentWithLlm(text, s.activeCampusV2.name)).data;
      const firstStart = parsed.periods[0]?.startTime || '08:00';
      return {
        schedule: {
          id: `recognized_${parsed.periods.length}_${firstStart.replace(':', '')}`,
          name: parsed.name,
          periods: parsed.periods.map(({ startTime, endTime }) => ({ startTime, endTime })),
          morningCount: parsed.morningCount,
          afternoonCount: parsed.afternoonCount,
          eveningCount: parsed.eveningCount,
          winterOffsetMin: parsed.winterOffsetMin,
        },
        source: mode,
        summary: parsed.summary,
      };
    },

    saveCourseCatalog: async (params) => {
      const s = stateRef.current;
      const rawCourses = Array.isArray(params.courses) ? params.courses : [];
      const fallbackStart = normalizeIsoDate(asString(params.termStart) || s.draft.scheduleValidFrom || mondayIsoDate());
      const sanitized: ScheduleCourse[] = [];
      for (const item of rawCourses) {
        if (!isPlainRecord(item)) continue;
        const title = asString(item.title).trim();
        const place = asString(item.place).trim() || '校园教室';
        const weekdays = Array.isArray(item.weekdays)
          ? [...new Set(item.weekdays.map((d) => Math.trunc(Number(d))).filter((d) => d >= 1 && d <= 7))]
          : [];
        const time = Math.trunc(asNumber(item.time, -1));
        const endTime = Math.trunc(asNumber(item.end_time, -1));
        if (!title || !weekdays.length || time < 0 || endTime <= time || endTime > 1440) continue;
        const validFrom = normalizeIsoDate(asString(item.valid_from), fallbackStart);
        const validToRaw = normalizeIsoDate(asString(item.valid_to), validFrom);
        const validTo = validToRaw < validFrom ? validFrom : validToRaw;
        const room = asString(item.room).trim();
        const teacher = asString(item.teacher).trim();
        const weeksText = asString(item.weeks_text).trim();
        const startPeriod = Math.trunc(asNumber(item.start_period, 0));
        const endPeriod = Math.trunc(asNumber(item.end_period, 0));
        const id = asString(item.id).trim();
        const delivery = item.delivery === 'online' ? 'online' : 'offline';
        sanitized.push({
          ...(id ? { id } : {}),
          title,
          weekdays,
          valid_from: validFrom,
          valid_to: validTo,
          time,
          end_time: endTime,
          place,
          ...(room ? { room } : {}),
          ...(teacher ? { teacher } : {}),
          ...(weeksText ? { weeks_text: weeksText } : {}),
          ...(startPeriod >= 1 && endPeriod >= startPeriod ? { start_period: startPeriod, end_period: endPeriod } : {}),
          delivery,
          source: asString(item.source) || 'manual',
        });
      }
      const campusId = asString(params.targetCampusId || params.campusId) || s.activeCampusV2.id;
      await s.saveCourseCatalog(sanitized, campusId);
      return { count: sanitized.length };
    },

    createCampus: async (params) => {
      const s = stateRef.current;
      const school = asString(params.school).trim();
      const name = asString(params.name).trim();
      if (!school || !name) throw new Error('请填写学校名称与校区名称。');
      const created = await s.createCampusV2({
        school,
        name,
        short: asString(params.short).trim() || undefined,
        startName: asString(params.startName).trim() || undefined,
        goalName: asString(params.goalName).trim() || undefined,
      });
      return {
        campus: created,
        campuses: stateRef.current.campusesV2,
        activeCampusId: created.id,
        courseCatalog: stateRef.current.courseCatalog,
        scheduledBlocks: stateRef.current.scheduledBlocks,
      };
    },

    selectCampus: async (params) => {
      const id = asString(params.id).trim();
      if (!id) throw new Error('缺少校区编号。');
      await stateRef.current.selectCampusV2(id);
      return {
        activeCampusId: id,
        campuses: stateRef.current.campusesV2,
        courseCatalog: stateRef.current.courseCatalog,
        scheduledBlocks: stateRef.current.scheduledBlocks,
        sampleSummary: stateRef.current.episodicSampleSummary,
      };
    },

    deleteCampus: async (params) => {
      const id = asString(params.id).trim();
      if (!id) throw new Error('缺少要删除的校区编号。');
      const res = await stateRef.current.deleteCampusV2(id);
      return {
        ...res,
        scheduledBlocks: stateRef.current.scheduledBlocks,
        sampleSummary: stateRef.current.episodicSampleSummary,
      };
    },

    upsertMobilityProfile: async (params) => {
      const s = stateRef.current;
      const id = asString(params.id).trim() || `m-${Date.now().toString(36)}`;
      const name = asString(params.name).trim();
      const short = asString(params.short).trim().toUpperCase();
      const speedKmh = Math.max(0.5, asNumber(params.speedKmh, 4.8));
      if (!name || !short) throw new Error('请填写通行方式名称与短标。');
      const existing = s.mobilityProfiles.find((item) => item.id === id);
      const profile: MobilityProfile = {
        id,
        name,
        short,
        speedKmh,
        ratio: speedToRatio(speedKmh),
        overheadMin: Math.max(0, Math.round(asNumber(params.overheadMin, 0))),
        allowStairs: params.allowStairs !== false && params.stairs !== false,
        builtin: existing?.builtin ?? Boolean(params.builtin),
      };
      await s.upsertMobilityProfileV2(profile);
      return {
        profile,
        mobilityProfiles: stateRef.current.mobilityProfiles,
        activeMobilityId: stateRef.current.activeMobilityProfile.id,
      };
    },

    deleteMobilityProfile: async (params) => {
      const id = asString(params.id).trim();
      if (!id) throw new Error('缺少通行方式编号。');
      const res = await stateRef.current.deleteMobilityProfileV2(id);
      return {
        activeMobilityId: res.activeMobilityId,
        mobilityProfiles: res.profiles,
      };
    },

    selectMobilityProfile: async (params) => {
      const id = asString(params.id).trim();
      if (!id) throw new Error('缺少通行方式编号。');
      await stateRef.current.selectMobilityProfile(id);
      return {
        activeMobilityId: id,
        mobilityProfiles: stateRef.current.mobilityProfiles,
      };
    },

    upsertDayOverride: async (params) => {
      const s = stateRef.current;
      const campusId = asString(params.targetCampusId);
      const date = asString(params.date);
      const courseKey = asString(params.courseKey).trim();
      const kind = params.kind;
      if (campusId !== s.activeCampusV2.id || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !courseKey
          || (kind !== 'cancel' && kind !== 'room_change' && kind !== 'online')) throw new Error('单日课程覆盖无效。');
      const newRoom = asString(params.newRoom).trim();
      const newPlace = asString(params.newPlace).trim();
      if (kind === 'room_change' && !newRoom) throw new Error('请填写新教室。');
      await s.setDayOverrideV2({
        id: [campusId, date, courseKey].join('|'), campusId, date, courseKey, kind,
        ...(kind === 'room_change' ? { newRoom, newPlace: newPlace || newRoom } : {}),
        updatedAt: new Date().toISOString(),
      });
      return { saved: true };
    },

    clearDayOverride: async (params) => {
      const s = stateRef.current;
      const campusId = asString(params.targetCampusId);
      const date = asString(params.date);
      const courseKey = asString(params.courseKey).trim();
      if (campusId !== s.activeCampusV2.id || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !courseKey) {
        throw new Error('单日课程覆盖无效。');
      }
      await s.clearDayOverrideV2(date, courseKey, campusId);
      return { saved: true };
    },

    upsertEvent: async (params) => {
      const s = stateRef.current;
      const raw = isPlainRecord(params.event) ? params.event : params;
      const id = asString(raw.id).trim() || `ev-${Date.now().toString(36)}`;
      const title = asString(raw.title).trim();
      if (!title) throw new Error('事件标题不能为空。');
      const existing = s.eventsV2.find((item) => item.id === id);
      const nowIso = new Date().toISOString();
      const rawCat = asString(raw.category || raw.type);
      const category = (['cycle', 'ddl', 'fixed', 'habit', 'errand'].includes(rawCat)
        ? rawCat
        : existing?.category ?? 'cycle') as UnifiedEvent['category'];
      const rawPri = asString(raw.priority);
      const priority = (['HIGH', 'MID', 'LOW'].includes(rawPri)
        ? rawPri
        : existing?.priority ?? 'MID') as UnifiedEvent['priority'];
      const nodeId = typeof raw.nodeId === 'string' && raw.nodeId.trim() ? raw.nodeId.trim() : null;
      const matchedNode = nodeId ? s.activeCampusV2.nodes.find((n) => n.id === nodeId) : undefined;
      const campusId = asString(raw.campusId).trim() || (nodeId ? s.activeCampusV2.id : existing?.campusId ?? null);
      const credLabel = asString(raw.credential);
      const credCode = typeof raw.pickupCode === 'string' && raw.pickupCode.trim()
        ? raw.pickupCode.trim()
        : (isPlainRecord(raw.credential) && typeof raw.credential.code === 'string' ? raw.credential.code.trim() || null : null);
      const credKind = isPlainRecord(raw.credential) && ['pickup', 'food', 'booking', 'plain'].includes(asString(raw.credential.kind))
        ? asString(raw.credential.kind) as UnifiedEvent['credential']['kind']
        : (credLabel === '取件码'
          ? 'pickup'
          : credLabel === '取餐码'
            ? 'food'
            : credLabel === '预约号'
              ? 'booking'
              : credLabel !== '普通任务' && credCode ? 'pickup' : 'plain');
      const event: UnifiedEvent = {
        id,
        title,
        category,
        durationMin: Math.max(5, Math.min(480, Math.round(asNumber(raw.durationMin ?? raw.duration, existing?.durationMin ?? 30)))),
        priority,
        nodeId,
        campusId,
        placeName: matchedNode?.name ?? asString(raw.placeName, ''),
        deadlineText: typeof raw.deadlineText === 'string'
          ? (raw.deadlineText.trim() || null)
          : (typeof raw.ddl === 'string' ? (raw.ddl.trim() || null) : existing?.deadlineText ?? null),
        deadlineIso: typeof raw.deadlineIso === 'string' ? (raw.deadlineIso.trim() || null) : existing?.deadlineIso ?? null,
        fixedStartMin: typeof raw.fixedStartMin === 'number' ? raw.fixedStartMin : existing?.fixedStartMin ?? null,
        fixedEndMin: typeof raw.fixedEndMin === 'number' ? raw.fixedEndMin : existing?.fixedEndMin ?? null,
        credential: {
          kind: credKind,
          code: credCode,
          note: asString(raw.note, existing?.credential?.note ?? ''),
        },
        completed: typeof raw.completed === 'boolean' ? raw.completed : Boolean(existing?.completed),
        lastCompletedDate: typeof raw.lastCompletedDate === 'string' ? raw.lastCompletedDate : existing?.lastCompletedDate ?? null,
        aiEstimated: typeof raw.aiEstimated === 'boolean' ? raw.aiEstimated : Boolean(existing?.aiEstimated),
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      await s.upsertEventV2(event);
      return { event, events: stateRef.current.eventsV2 };
    },

    setEventCompleted: async (params) => {
      const id = asString(params.id).trim();
      if (!id) throw new Error('缺少事件编号。');
      await stateRef.current.setEventCompletedV2(id, Boolean(params.completed));
      return { events: stateRef.current.eventsV2 };
    },

    completeFocusSession: async (params) => {
      const s = stateRef.current;
      const eventId = asString(params.eventId).trim();
      const date = asString(params.date).trim();
      if (!eventId || !isLocalDate(date)) throw new Error('专注结算缺少有效事件或日期。');
      const event = s.eventsV2.find((item) => item.id === eventId);
      if (!event) throw new Error('待办事件不存在。');
      const recordSample = params.recordSample === true;
      const sample = recordSample ? {
        id: asString(params.sampleId).trim() || `sample-${Crypto.randomUUID()}`,
        kind: 'focus' as const,
        campusId: s.activeCampusV2.id,
        mobilityId: null,
        fromNodeId: null,
        toNodeId: null,
        expectedMin: Math.max(0.5, asNumber(params.expectedMin, event.durationMin)),
        actualMin: Math.max(1, asNumber(params.actualMin, event.durationMin)),
        isIncident: false,
        eventId,
        taskType: event.category,
        outcome: params.outcome === 'blocked' ? 'blocked' as const : 'smooth' as const,
        recordedAt: new Date().toISOString(),
      } : undefined;
      const result = await s.completeFocusSessionV2({
        eventId,
        date,
        blockId: asString(params.blockId) || null,
        recordSample,
        ...(sample ? { sample } : {}),
      });
      return result;
    },

    deleteEvent: async (params) => {
      const id = asString(params.id).trim();
      if (!id) throw new Error('缺少要删除的事件编号。');
      await stateRef.current.deleteEventV2(id);
      return {
        deletedId: id,
        events: await listSavedEvents(),
        scheduledBlocks: await listDateBlocks(),
      };
    },

    generateCampusWithAi: async (params) => {
      const s = stateRef.current;
      const campusId = asString(params.targetCampusId);
      const requestSeq = asNumber(params.requestSeq, 0);
      if (campusId !== s.activeCampusV2.id) throw new Error('校区已切换，请重试。');
      const request = {};
      mapRequest.current = request;
      campusMapPreview.current = null;
      const schoolName = asString(params.schoolName).trim() || `${s.activeCampusV2.school} ${s.activeCampusV2.name}`;
      const promptText = asString(params.promptText).trim();
      const whitelistBuildings = Array.isArray(params.whitelistBuildings)
        ? [...new Set(params.whitelistBuildings.map((item) => asString(item).trim()).filter(Boolean))]
        : [];
      const strictWhitelist = whitelistBuildings.length > 0;
      const response = await runCampusMapperAgent({
        schoolName,
        promptText: promptText || (strictWhitelist ? `仅补全以下课表所需建筑并接入现有路网，不要添加其它无关建筑：${whitelistBuildings.join('、')}` : undefined),
        existingPlaces: s.activeCampusV2.nodes.map((node) => node.name),
        l3Memories: s.l3Memories,
        ...(strictWhitelist ? { unknownPlaces: whitelistBuildings, strictWhitelist: true } : {}),
      });
      const merged = mergeMappedGraphIntoCampusV2(
        s.activeCampusV2,
        response.data,
        strictWhitelist ? { strictWhitelist: whitelistBuildings } : undefined,
      );
      if (mapRequest.current !== request || stateRef.current.activeCampusV2.id !== campusId) return { campusId, requestSeq, canceled: true };
      campusMapPreview.current = { campusId, requestSeq, campus: merged.campus, baseUpdatedAt: s.activeCampusV2.updatedAt };
      return {
        campusId, requestSeq,
        campus: merged.campus,
        addedNodes: merged.addedNodes,
        addedEdges: merged.addedEdges,
        addedNodeNames: merged.addedNodeNames,
        summary: response.data.summary || `已新增 ${merged.addedNodes} 栋建筑与 ${merged.addedEdges} 条路段`,
        latencyMs: response.latencyMs,
        model: response.model,
      };
    },

    commitCampusMap: async (params) => {
      const preview = campusMapPreview.current;
      const isCurrent = () => !!preview && campusMapPreview.current === preview
        && stateRef.current.activeCampusV2.id === preview.campusId
        && stateRef.current.activeCampusV2.updatedAt === preview.baseUpdatedAt;
      if (!preview || !isCurrent() || preview.campusId !== params.targetCampusId || preview.requestSeq !== params.requestSeq) {
        throw new Error('校区或路网已更新，请重新生成。');
      }
      await stateRef.current.saveCampusV2(preview.campus, { updateOnly: true, isCurrent });
      if (campusMapPreview.current === preview) campusMapPreview.current = null;
      return { campusId: preview.campusId, requestSeq: preview.requestSeq };
    },

    estimateEvent: async (params) => {
      const text = asString(params.text).trim();
      if (!text) throw new Error('请输入一句话事件描述。');
      const s = stateRef.current;
      return runEventEstimatorWithMobileLlm(text, s.activeCampusV2, s.l3Memories);
    },

    autoSchedule: async (params) => {
      const startedAt = Date.now();
      const s = stateRef.current;
      const date = asString(params.date) || localIsoDate();
      const today = localIsoDate();
      const nowMin = localNowMin();
      const pressure = params.pressure === 'relaxed' || params.pressure === 'balanced' || params.pressure === 'sprint'
        ? params.pressure
        : s.restRules.pressure;
      if (!isLocalDate(date) || date < today) throw new Error('请选择今天或之后的排程日期。');
      const campusId = s.activeCampusV2.id;
      const restRules = applyPlannerL3Preferences({ ...s.restRules, pressure }, s.l3Memories);
      const rawGaps = computeDayGapsV2(
        s.courseCatalog,
        date,
        s.dayOverrides.filter((item) => !item.campusId || item.campusId === s.activeCampusV2.id),
        s.activeCampusV2,
        s.activeMobilityProfile,
        {
          bufferMin: s.draft.buffer,
          minGapThresholdMin: s.prefsV2.minGapThresholdMin,
          restRules,
        },
      );
      const gaps = trimGapsForCurrentTime(rawGaps, date, today, nowMin, s.prefsV2.minGapThresholdMin);
      const plannerGaps: PlannerGap[] = gaps.map((gap) => ({
        id: gap.id,
        date: gap.date,
        startMin: gap.startMin,
        endMin: gap.endMin,
        usableStartMin: gap.usableStartMin,
        usableEndMin: gap.usableEndMin,
      }));
      const campusEvents = s.eventsV2.filter((ev) => !ev.campusId || ev.campusId === s.activeCampusV2.id);
      // 保留用户手动落位积木作为固定锚点，自动排程预览围绕手动积木重新规划（零写入 SQLite）
      const manualExistingBlocks = s.scheduledBlocks.filter(
        (block) => block.date === date && (!block.campusId || block.campusId === campusId)
          && block.source !== 'auto' && block.status !== 'bumped',
      );
      const result = autoScheduleEventsAntiBurnout(
        campusEvents.filter((event) => !isRecurringEventCompletedOn(event, date)),
        plannerGaps,
        manualExistingBlocks,
        restRules,
      );
      const auditResult = auditPlannerBlocks(campusEvents, result.placedBlocks, restRules, manualExistingBlocks);
      const auditErrors = auditResult.issues;
      const trace = buildRouteAgentTrace([
        {
          tier: '01',
          roleCode: 'SUPERVISOR',
          roleName: '防卷总控',
          engine: 'deterministic',
          status: 'ok',
          summary: `预览档位：${restRules.pressure}（目标日 ${date}${date === today ? ` · 已过滤 ${String(Math.floor(nowMin / 60)).padStart(2, '0')}:${String(nowMin % 60).padStart(2, '0')} 前已过时段` : ''}）`,
          detail: `午休 ${restRules.lunchStart}–${restRules.lunchEnd} 与夜间静默受保护，保留 ${manualExistingBlocks.length} 个手动积木。`,
        },
        {
          tier: '02',
          roleCode: 'PLANNER',
          roleName: '本机防卷排程预览',
          engine: 'deterministic',
          status: 'ok',
          summary: `拟排入 ${result.placedBlocks.length} 块（${result.summary.plannedMin} 分），留白 ${result.summary.freeRestMin} 分`,
          detail: `在 ${plannerGaps.length} 段未来可用空窗内生成方案，等待用户确认后再写入日程安排。`,
        },
        {
          tier: '03',
          roleCode: 'AUDITOR',
          roleName: '零记忆审计员',
          engine: 'deterministic',
          status: auditErrors.length ? 'blocked' : 'ok',
          summary: auditErrors.length ? auditErrors[0] : 'PASS / AUDIT · 零记忆校验通过，可安全确认写入',
          detail: '只读预览未改动 SQLite；点击「确认写入日程安排」后生效并支持一键撤回。',
        },
      ]);
      trace.totalLatencyMs = Date.now() - startedAt;
      const previewId = 'prev-' + Crypto.randomUUID();
      autoSchedulePreviewRef.current = { previewId, campusId, date, blocks: result.placedBlocks,
        auditErrors, ddlLocked: auditResult.ddlLocked, createdAt: Date.now() };
      s.setLastAgentTrace(trace);
      return {
        previewId,
        campusId,
        dryRun: true,
        date,
        nowMin: date === today ? nowMin : null,
        gapsCount: plannerGaps.length,
        ...result,
        auditErrors,
        ddlLocked: auditResult.ddlLocked,
        trace,
      };
    },

    commitAutoSchedule: async (params) => {
      const s = stateRef.current;
      const campusId = s.activeCampusV2.id;
      const pending = autoSchedulePreviewRef.current;
      const preview = requirePlannerDraft(pending, params.previewId, pending?.previewId, asString(params.campusId), campusId);
      const { date } = preview;
      if (date < localIsoDate()) throw new Error('预览日期已过期，请重新生成排程预览。');
      enforcePlannerAudit({ ddlLocked: preview.ddlLocked, issues: preview.auditErrors });
      const nowMin = date === localIsoDate() ? localNowMin() : 0;
      const campusEvents = s.eventsV2.filter((event) => !event.campusId || event.campusId === campusId);
      const manual = s.scheduledBlocks.filter((block) => block.date === date && block.source !== 'auto'
        && (!block.campusId || block.campusId === campusId));
      const smoothed = smoothJustExpiredBlocks(preview.blocks, nowMin, manual.map((block) => ({ startMin: block.startMin, endMin: block.endMin })));
      let validBlocks = smoothed.blocks;
      let skippedPast = smoothed.skippedPast;
      const first = [...preview.blocks].sort((left, right) => left.startMin - right.startMin)[0];
      const shiftedFirst = first && validBlocks.find((block) => block.id === first.id && block.startMin === nowMin);
      if (shiftedFirst) {
        const others = validBlocks.filter((block) => block.id !== shiftedFirst.id);
        try {
          enforcePlannerAudit(auditPlannerBlocks(campusEvents, [shiftedFirst], s.restRules, [...manual, ...others]));
        } catch {
          validBlocks = others;
          skippedPast += 1;
        }
      }
      if (!validBlocks.length) throw new Error('没有可写入的未过期积木，请重新生成排程预览。');
      enforcePlannerAudit(auditPlannerBlocks(campusEvents, validBlocks, s.restRules, manual));
      if (validBlocks.some((block) => !campusEvents.some((event) => event.id === block.eventId && !event.completed))) {
        throw new Error('仅可对未完成待办生成排程积木。');
      }
      const label = 'AI 排程 · ' + date + '（' + validBlocks.length + ' 块）';
      autoSchedulePreviewRef.current = null;
      const committed = await s.commitAutoScheduleV2(date, validBlocks, label, campusId);
      return {
        date,
        committedCount: validBlocks.length,
        skippedPast,
        blocks: committed.blocks,
        allBlocks: await listDateBlocks(),
        undoEntry: committed.undoEntry,
      };
    },

    undoScheduleOp: async (params) => {
      const opId = asString(params.opId).trim() || undefined;
      const result = await stateRef.current.undoScheduleOpV2(opId);
      return {
        ...result,
        allBlocks: await listDateBlocks(),
        lastUndoEntry: stateRef.current.scheduleUndoLog.find((entry) => !entry.undone) ?? null,
      };
    },

    reviewSchedule: async (params) => {
      const startedAt = Date.now();
      const s = stateRef.current;
      const date = asString(params.date) || localIsoDate();
      const today = localIsoDate();
      const nowMin = localNowMin();
      const rawGaps = computeDayGapsV2(
        s.courseCatalog,
        date,
        s.dayOverrides.filter((item) => !item.campusId || item.campusId === s.activeCampusV2.id),
        s.activeCampusV2,
        s.activeMobilityProfile,
        {
          bufferMin: s.draft.buffer,
          minGapThresholdMin: s.prefsV2.minGapThresholdMin,
          restRules: s.restRules,
        },
      );
      const gaps = trimGapsForCurrentTime(rawGaps, date, today, nowMin, s.prefsV2.minGapThresholdMin);
      const campusEvents = s.eventsV2.filter((ev) => !ev.campusId || ev.campusId === s.activeCampusV2.id);
      const dateBlocks = s.scheduledBlocks.filter((block) => block.date === date && block.status !== 'bumped'
        && (!block.campusId || block.campusId === s.activeCampusV2.id));
      const auditResult = auditPlannerBlocks(campusEvents, dateBlocks, s.restRules);
      const placedIds = new Set(dateBlocks.map((b) => b.eventId));
      const pendingHigh = campusEvents.filter((ev) => !ev.completed && ev.priority === 'HIGH' && !placedIds.has(ev.id));
      const freeGapMin = gaps.reduce((sum, g) => sum + g.usableMin, 0);
      const issues = [...auditResult.issues];
      if (pendingHigh.length > 0) {
        issues.push(`尚有 ${pendingHigh.length} 项高优待办未排入 ${date}：${pendingHigh.map((e) => e.title).slice(0, 2).join('、')}`);
      }
      const trace = buildRouteAgentTrace([
        {
          tier: '03',
          roleCode: 'AUDITOR',
          roleName: '只读复核审计员',
          engine: 'deterministic',
          status: auditResult.issues.length ? 'blocked' : issues.length ? 'warn' : 'ok',
          summary: issues.length ? issues[0] : `PASS / READ-ONLY · ${date} 已排 ${dateBlocks.length} 块，剩余可用空窗 ${freeGapMin} 分`,
          detail: '本次为只读零记忆复核，未改动任何事件池或日程安排。',
        },
      ]);
      trace.totalLatencyMs = Date.now() - startedAt;
      s.setLastAgentTrace(trace);
      return {
        readOnly: true,
        date,
        placedCount: dateBlocks.length,
        pendingHighCount: pendingHigh.length,
        freeGapMin,
        auditErrors: issues,
        ddlLocked: auditResult.ddlLocked,
        summary: issues.length ? issues[0] : `复核通过：${date} 已排 ${dateBlocks.length} 块，可用空窗 ${freeGapMin} 分`,
        trace,
      };
    },

    readDateBlocks: async (params) => {
      const date = asString(params.date);
      const campusId = asString(params.expectedCampusId);
      const blocks = await listDateBlocks(date || undefined);
      if (campusId !== stateRef.current.activeCampusV2.id) throw new Error('校区已切换。');
      return { date, campusId, blocks };
    },

    syncDateBlocks: async (params) => {
      const s = stateRef.current;
      const date = asString(params.date) || localIsoDate();
      const expectedCampusId = asString(params.expectedCampusId);
      const version = Number(params.version);
      const sessionId = asString(params.sessionId);
      if (!expectedCampusId || !sessionId || !Number.isSafeInteger(version) || version <= 0) {
        throw new Error('日程积木同步参数无效。');
      }
      const versionKey = JSON.stringify([sessionId, expectedCampusId, date]);
      const rawBlocks = Array.isArray(params.blocks) ? params.blocks : [];
      const nowIso = new Date().toISOString();
      const sanitized: ScheduledBlock[] = [];
      for (const item of rawBlocks) {
        if (!isPlainRecord(item)) continue;
        const eventId = asString(item.eventId);
        const gapId = asString(item.gapId);
        const startMin = Math.trunc(asNumber(item.startMin, -1));
        const endMin = Math.trunc(asNumber(item.endMin, -1));
        if (!eventId || !gapId || startMin < 0 || endMin <= startMin || endMin > 1440) continue;
        sanitized.push({
          id: asString(item.id) || `${eventId}-${date}-${startMin}`,
          eventId,
          date,
          gapId,
          startMin,
          endMin,
          partIndex: Math.max(1, Math.trunc(asNumber(item.partIndex, 1))),
          partTotal: Math.max(1, Math.trunc(asNumber(item.partTotal, 1))),
          campusId: asString(item.campusId) || expectedCampusId,
          status: item.status === 'done' || item.status === 'bumped' ? item.status : 'placed',
          source: item.source === 'auto' ? 'auto' : 'manual',
          updatedAt: asString(item.updatedAt) || nowIso,
        });
      }
      const blocks = await s.syncDateBlocksV2(date, sanitized, expectedCampusId, () => {
        if (s.backupRestoreRevision !== stateRef.current.backupRestoreRevision) throw new Error('数据已恢复，请重试。');
        return version > (dateBlockVersions.current.get(versionKey) ?? 0);
      }, () => {
        dateBlockVersions.current.set(versionKey, version);
      });
      return { date, campusId: expectedCampusId, version: dateBlockVersions.current.get(versionKey), blocks };
    },

    negotiateLazy: async (params) => {
      const text = asString(params.text).trim();
      if (!text) throw new Error('请输入排程调整意图。');
      const s = stateRef.current;
      const nowDate = new Date();
      const today = localIsoDate(nowDate);
      const campusId = s.activeCampusV2.id;
      if (params.campusId !== campusId) throw new Error('校区已切换，请重新发起协商。');
      const request = ++negotiationRequest.current;
      negotiationDraftRef.current = null;
      const l1History = params.todayIso === today && Array.isArray(params.l1History)
        ? (params.l1History as L1NegotiationTurn[]).slice(-12).filter((turn) => turn
          && (turn.role === 'user' || turn.role === 'assistant') && typeof turn.text === 'string') : [];
      const dates = [today, addLocalDays(today, 1), addLocalDays(today, 2)];
      const plannerGaps = dates.flatMap((date) => plannerGapsForDate(s, date, nowDate));
      const events = s.eventsV2.filter((event) => !event.campusId || event.campusId === campusId);
      const blocks = s.scheduledBlocks.filter((block) => dates.includes(block.date)
        && (!block.campusId || block.campusId === campusId));
      const result = await runLazyNegotiationWithMobileLlm(text, {
        events, blocks, gaps: plannerGaps, restRules: s.restRules,
        l1History, l3SupervisorMemories: s.l3Memories, nowDate,
      });
      if (request !== negotiationRequest.current || stateRef.current.activeCampusV2.id !== campusId || localIsoDate() !== today) {
        throw new Error('协商会话已更新，请重新发起协商。');
      }
      const changedEvents = result.events.filter((event) => !events.includes(event));
      const changedDates = affectedPlannerDates(blocks, result.blocks);
      // The rejected DDL move is never staged. Only the audited workload reduction is adoptable.
      const canApplyCompromise = result.ddlLocked && result.auditErrors.length === 0 && changedDates.length > 0
        && result.diffs.every((diff) => diff.kind === 'resize');
      const draftId = changedDates.length || changedEvents.length ? 'draft-' + Crypto.randomUUID() : null;
      negotiationDraftRef.current = draftId ? {
        draftId, campusId, today, dates: changedDates, events: changedEvents, blocks: result.blocks,
        baseBlocks: blocks, baseEvents: events, ddlLocked: result.ddlLocked && !canApplyCompromise,
        auditErrors: result.auditErrors, createdAt: Date.now(),
      } : null;
      s.setLastAgentTrace(result.trace);
      return { ...result, draftId, canApplyCompromise, campusId, todayIso: today };
    },

    commitNegotiation: async (params) => {
      const s = stateRef.current;
      const campusId = s.activeCampusV2.id;
      const pending = negotiationDraftRef.current;
      const draft = requirePlannerDraft(pending, params.draftId, pending?.draftId, asString(params.campusId), campusId);
      if (draft.today !== localIsoDate()) throw new Error('协商日期已过期，请重新发起协商。');
      enforcePlannerAudit({ ddlLocked: draft.ddlLocked, issues: draft.auditErrors });
      if (!draft.dates.length && !draft.events.length) throw new Error('本轮协商没有可采纳的调整。');
      const currentBlocks = s.scheduledBlocks.filter((block) => draft.dates.includes(block.date)
        && (!block.campusId || block.campusId === campusId));
      const base = draft.baseBlocks.filter((block) => draft.dates.includes(block.date));
      if (currentBlocks.length !== base.length || currentBlocks.some((block) => !base.includes(block))) {
        throw new Error('相关日期的日程已变更，请重新发起协商。');
      }
      const currentEvents = s.eventsV2.filter((event) => !event.campusId || event.campusId === campusId);
      if (draft.events.some((event) => !currentEvents.includes(draft.baseEvents.find((item) => item.id === event.id)!))) {
        throw new Error('协商事件已变更，请重新发起协商。');
      }
      const finalBlocks = draft.blocks.filter((block) => draft.dates.includes(block.date));
      const changed = finalBlocks.filter((block) => !base.includes(block));
      if (changed.some((block) => !currentEvents.some((event) => event.id === block.eventId && !event.completed))) {
        throw new Error('协商事件已变更，请重新发起协商。');
      }
      const finalEvents = currentEvents.map((event) => draft.events.find((item) => event.id === item.id) ?? event);
      enforcePlannerAudit(auditPlannerBlocks(finalEvents, changed, s.restRules, finalBlocks.filter((block) => base.includes(block))));
      const minutesToday = (blocks: ScheduledBlock[]) => blocks.filter((block) => block.date === draft.today && block.status !== 'bumped')
        .reduce((sum, block) => sum + block.endMin - block.startMin, 0);
      const beforeMin = minutesToday(base);
      const afterMin = minutesToday(finalBlocks);
      negotiationDraftRef.current = null;
      const saved = await persistNegotiation({ ...draft, events: draft.events.map((event) => ({ ...event, campusId })) }, {
        id: 'sample-' + draft.draftId,
        kind: 'negotiate',
        campusId,
        mobilityId: null,
        fromNodeId: null,
        toNodeId: null,
        expectedMin: beforeMin,
        actualMin: afterMin,
        isIncident: false,
        recordedAt: new Date().toISOString(),
      }, s);
      return {
        committed: true,
        dates: draft.dates,
        events: await listSavedEvents(),
        allBlocks: [...(await listDateBlocks()).filter((block) => !draft.dates.includes(block.date)), ...saved],
        sampleSummary: stateRef.current.episodicSampleSummary,
      };
    },

    recordSample: async (params) => {
      const s = stateRef.current;
      const kind = (['travel', 'handle', 'queue', 'negotiate', 'focus'].includes(asString(params.kind))
        ? asString(params.kind)
        : 'travel') as EpisodicSampleKind;
      const expectedMin = Math.max(0.5, asNumber(params.expectedMin, 5));
      const actualMin = Math.max(0.5, asNumber(params.actualMin, expectedMin));
      await s.recordEpisodicSampleV2({
        id: asString(params.id).trim() || `sample-${Crypto.randomUUID()}`,
        kind,
        campusId: s.activeCampusV2.id,
        mobilityId: asString(params.mobilityId, s.activeMobilityProfile.id) || null,
        fromNodeId: asString(params.fromNodeId) || null,
        toNodeId: asString(params.toNodeId) || null,
        expectedMin,
        actualMin,
        isIncident: kind === 'focus' ? false : Boolean(params.isIncident),
        eventId: asString(params.eventId) || null,
        taskType: asString(params.taskType) as EpisodicSample['taskType'],
        outcome: params.outcome === 'blocked' || params.outcome === 'smooth' ? params.outcome : null,
        recordedAt: new Date().toISOString(),
      });
      return {
        recorded: true,
        sampleSummary: stateRef.current.episodicSampleSummary,
        episodicSampleCount: stateRef.current.episodicSampleCount,
      };
    },

    getSampleSummary: async () => {
      return stateRef.current.episodicSampleSummary;
    },

    listEpisodicSamples: async (params) => {
      const campusId = optionalSampleCampusId(params.campusId);
      const samples = await stateRef.current.listEpisodicSamplesV2({ campusId });
      const { campusesV2, mobilityProfiles, eventsV2 } = stateRef.current;
      const campuses = new Map(campusesV2.map((campus) => [campus.id, {
        name: campus.name,
        nodes: new Map(campus.nodes.map((node) => [node.id, node.name])),
      }]));
      const modes = new Map(mobilityProfiles.map((mode) => [mode.id, mode.name]));
      const events = new Map(eventsV2.map((event) => [event.id, event]));
      return samples.map((sample) => {
        const campus = campuses.get(sample.campusId);
        const event = sample.eventId ? events.get(sample.eventId) : undefined;
        return {
          ...sample,
          campusName: campus?.name,
          fromName: sample.fromNodeId ? campus?.nodes.get(sample.fromNodeId) : undefined,
          toName: sample.toNodeId ? campus?.nodes.get(sample.toNodeId) : undefined,
          mobilityName: sample.mobilityId ? modes.get(sample.mobilityId) : undefined,
          eventTitle: event?.title,
          taskType: sample.taskType ?? event?.category,
        };
      });
    },

    deleteEpisodicSample: async (params) => {
      const id = asString(params.id);
      if (!id.trim()) throw new Error('样本 ID 必须为非空字符串。');
      return stateRef.current.deleteEpisodicSampleV2(id);
    },

    clearEpisodicSamples: async (params) => {
      if (Object.keys(params).some((key) => key !== 'campusId' && key !== 'onlyExcluded')) {
        throw new Error('清理样本参数无效。');
      }
      const campusId = optionalSampleCampusId(params.campusId);
      if (typeof params.onlyExcluded !== 'boolean') throw new Error('请明确指定是否仅清理隔离样本。');
      return stateRef.current.clearEpisodicSamplesV2({ campusId, onlyExcluded: params.onlyExcluded });
    },

    saveLlmConfig: async (params) => {
      const baseUrl = asString(params.baseUrl).trim();
      const model = asString(params.model).trim();
      const apiKey = typeof params.apiKey === 'string' && params.apiKey.trim() ? params.apiKey.trim() : undefined;
      await saveLlmProviderConfig({ baseUrl, model, ...(apiKey !== undefined ? { apiKey } : {}) });
      const status = await loadLlmProviderConfig();
      return { llm: status };
    },

    testLlmConnection: async () => testLlmConnection(),

    clearLlmKey: async () => {
      await clearMobileLlmKey();
      const status = await loadLlmProviderConfig();
      return { llm: status };
    },

    upsertL3Memory: async (params) => {
      const scope = (['SUPERVISOR', 'MAPPER', 'ESTIMATOR', 'PLANNER'].includes(asString(params.scope))
        ? asString(params.scope)
        : 'PLANNER') as MemoryScope;
      const topicKey = asString(params.topicKey).trim();
      const text = asString(params.text).trim();
      await stateRef.current.upsertL3MemoryV2({ scope, topicKey, text });
      return {
        l3Memories: stateRef.current.l3Memories,
        l3Budget: summarizeL3Budget(stateRef.current.l3Memories),
      };
    },

    removeL3Memory: async (params) => {
      const id = asString(params.id);
      if (!id) throw new Error('缺少记忆条目编号。');
      await stateRef.current.removeL3MemoryV2(id);
      return {
        l3Memories: stateRef.current.l3Memories,
        l3Budget: summarizeL3Budget(stateRef.current.l3Memories),
      };
    },

    clearL3Memories: async () => {
      await stateRef.current.clearL3MemoriesV2();
      return {
        l3Memories: [],
        l3Budget: summarizeL3Budget([]),
      };
    },

    runEvolutionAnalysis: async () => {
      const createdCount = await stateRef.current.runEvolutionAnalysis();
      return {
        createdCount,
        evolutionProposals: stateRef.current.evolutionProposals,
        episodicSampleCount: stateRef.current.episodicSampleCount,
      };
    },

    resolveProposal: async (params) => {
      const id = asString(params.id);
      const decision = params.decision === 'rejected' ? 'rejected' : 'accepted';
      if (!id) throw new Error('缺少进化提案编号。');
      await stateRef.current.resolveEvolutionProposal(id, decision);
      return {
        evolutionProposals: stateRef.current.evolutionProposals,
        campuses: stateRef.current.campusesV2,
        mobilityProfiles: stateRef.current.mobilityProfiles,
        l3Memories: stateRef.current.l3Memories,
        l3Budget: summarizeL3Budget(stateRef.current.l3Memories),
      };
    },

    exportCampusShare: async (params) => {
      const json = exportCampusV2ShareJson(stateRef.current.activeCampusV2);
      let shared = false;
      if (params.share !== false) {
        try {
          await Share.share({ message: json, title: '时隙协议脱敏校园路网 JSON' });
          shared = true;
        } catch {
          shared = false;
        }
      }
      return { json, shared };
    },

    exportPersonalBackup: async (params) => {
      const json = await stateRef.current.exportPersonalBackupJson();
      let shared = false;
      if (params.share !== false) {
        try {
          await Share.share({ message: json, title: '时隙协议完整个人数据备份 JSON' });
          shared = true;
        } catch {
          shared = false;
        }
      }
      return { json, shared };
    },

    importBackupJson: async (params) => {
      await stateRef.current.importPersonalBackupJson(asString(params.json));
      return { restored: true };
    },

    pickAndRestoreBackup: async () => {
      const selection = await File.pickFileAsync({
        mimeTypes: ['application/json', 'text/plain', 'application/octet-stream'],
      });
      if (selection.canceled) return { canceled: true };
      const content = await selection.result.text();
      await stateRef.current.importPersonalBackupJson(content);
      return { canceled: false };
    },

    openNativeRoute: (params) => {
      const route = params.route === 'conflicts' ? '/conflicts' : '/pair';
      router.push(route);
      return { opened: route };
    },

    pairLanPayload: async (params) => {
      const payloadText = asString(params.payloadText).trim();
      if (!payloadText) throw new Error('请粘贴电脑端复制的配对串。');
      await stateRef.current.pair(payloadText, asString(params.deviceName, '我的手机'));
      return { status: stateRef.current.syncStatus, conflictCount: stateRef.current.conflictCount };
    },

    syncLanNow: async () => {
      await stateRef.current.syncNow();
      return {
        status: stateRef.current.syncStatus,
        error: stateRef.current.syncError,
        conflictCount: stateRef.current.conflictCount,
      };
    },

    unpairLan: async () => {
      await stateRef.current.unpair();
      return {
        status: stateRef.current.syncStatus,
        error: stateRef.current.syncError,
        conflictCount: stateRef.current.conflictCount,
      };
    },

    resetLocalDemo: async () => {
      await saveDraft(WEBVIEW_SNAPSHOT_KEY, null);
      return { reset: true };
    },
  }), [buildBootstrapPayload, postToWeb, previewCachedScheduleFile, scheduleFileOptions]);

  const onWebMessage = useCallback((event: WebViewMessageEvent) => {
    const raw = event.nativeEvent.data;
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as { kind?: string; canHandleBack?: boolean };
      if (parsed.kind === 'ui-nav') {
        canHandleBackRef.current = Boolean(parsed.canHandleBack);
        return;
      }
    } catch {
      // Fall through to RPC dispatcher.
    }
    void dispatchSlotgridBridgeCall(raw, handlers).then((response) => {
      if (response) postToWeb(response);
    });
  }, [handlers, postToWeb]);

  const injectedBeforeLoad = useMemo(() => {
    const top = Math.max(0, Math.round(insets.top));
    const bottom = Math.max(0, Math.round(insets.bottom));
    const currentTheme = appState.themeMode === 'night' ? 'night' : 'day';
    return `(function(){try{var d=document.documentElement;d.dataset.nativeShell='true';d.dataset.theme='${currentTheme}';d.style.setProperty('--sg-safe-top','${top}px');d.style.setProperty('--sg-safe-bottom','${bottom}px');}catch(e){}})();true;`;
  }, [appState.themeMode, insets.bottom, insets.top]);

  if (webError) {
    return (
      <View style={[styles.fallback, { backgroundColor: theme.paper }]}>
        <View style={[styles.card, { backgroundColor: theme.panel, borderColor: theme.line, borderTopColor: theme.ink }]}>
          <Text style={[styles.kicker, { color: theme.muted }]}>{'// SLOTGRID WEBVIEW RECOVERY'}</Text>
          <Text style={[styles.title, { color: theme.ink }]}>离线终端界面加载失败</Text>
          <Text selectable style={[styles.message, { color: theme.danger }]}>{webError}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setWebError(null);
              setReloadNonce((n) => n + 1);
            }}
            style={[styles.retry, { backgroundColor: theme.signal }]}
          >
            <Text style={[styles.retryText, { color: theme.onSignal }]}>重新载入终端</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.paper }]}>
      <WebView<Record<string, unknown>>
        key={reloadNonce}
        ref={webViewRef}
        source={{ uri: ANDROID_ASSET_URI }}
        originWhitelist={['*']}
        javaScriptEnabled
        domStorageEnabled
        allowFileAccess
        allowFileAccessFromFileURLs
        allowUniversalAccessFromFileURLs
        mixedContentMode="never"
        overScrollMode="never"
        bounces={false}
        showsVerticalScrollIndicator={false}
        showsHorizontalScrollIndicator={false}
        setBuiltInZoomControls={false}
        setDisplayZoomControls={false}
        textZoom={100}
        androidLayerType="hardware"
        injectedJavaScriptBeforeContentLoaded={injectedBeforeLoad}
        onMessage={onWebMessage}
        onError={(syntheticEvent) => {
          canHandleBackRef.current = false;
          webReadyRef.current = false;
          const { description } = syntheticEvent.nativeEvent;
          setWebError(description || '无法载入本地 slotgrid/index.html 离线资产。');
        }}
        style={[styles.webview, { backgroundColor: theme.paper }]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  webview: { flex: 1 },
  fallback: { flex: 1, justifyContent: 'center', padding: 20 },
  card: { borderWidth: 1, borderTopWidth: 3, padding: 18, gap: 12 },
  kicker: { fontSize: 11, fontWeight: '800', letterSpacing: 1 },
  title: { fontSize: 20, fontWeight: '800' },
  message: { fontSize: 13, lineHeight: 20 },
  retry: { minHeight: 46, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  retryText: { fontSize: 15, fontWeight: '800' },
});
