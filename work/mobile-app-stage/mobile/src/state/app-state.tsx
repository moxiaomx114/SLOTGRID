import { courseCatalogDraftKey, loadCourseCatalogs, persistCampusCourseCatalog, restoreCourseCatalogs, type CatalogWriteOptions } from '@/src/domain/campus-course-catalog';
﻿import { AppState as NativeAppState } from 'react-native';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as Crypto from 'expo-crypto';
import { getLiveReminderCapabilitiesAsync, setAppForegroundAsync, stopLiveScheduleAsync, updateLiveScheduleAsync } from 'lan-pinned-fetch';

import { getCampusPreset, type CampusPresetId } from '@/src/domain/campus-presets';
import { createCustomCampus, exportCampusShareJson, importCampusShareJson, mergeMappedPlacesAndEdges, removeCampusPlace as removeCustomPlace, resolveActiveCampus, upsertCampusEdge as upsertCustomEdge, upsertCampusPlace as upsertCustomPlace, type CampusEdgeEntry, type CampusId, type CampusPlaceEntry, type CustomCampus, type PeriodSchedule, type ResolvedCampus } from '@/src/domain/custom-campus';
import { buildRouteAgentTrace, type AgentTraceReport } from '@/src/domain/agent-orchestration';
import { applyMobilityEdges, type MobilityMode } from '@/src/domain/mobility-and-inbox';
import { audit, plan } from '@/src/domain/planner';
import { isRecurringEventCompletedOn } from '@/src/domain/planner-v2';
import { currentClock, parseClock } from '@/src/domain/time';
import type { CampusSnapshot, CampusTask, RoutePlan } from '@/src/domain/types';
import { applyServerResolution, completeInboxNotice, confirmTripRouteReview as persistConfirmedTripRouteReview, getLocalDeviceId, listInboxNotices, loadAppEntities, loadPendingTripReview, loadClientState, loadDraft, resolveLocalConflict, saveClientState, saveDraft, saveLocalEntity, setSyncCredentialState } from '@/src/data/repository';
import { getDatabase } from '@/src/data/database';
import type { SyncEntity } from '@/src/data/repository';
import { hasPendingTripRouteReview, replanPersistedTrip, type TripReview } from '@/src/domain/trip-conflict-review';
import { completePairing, createPairingRequest, loadCredentials, parsePairingPayload, PinnedSyncClient, removeCredentials, saveCredentials, setLanSyncAllowed } from '@/src/data/sync-client';
import { createSyncV2Api, waitSyncV2 } from '@/src/data/sync-v2-api';
import { synchronize, type SyncCredentials } from '@/src/data/sync-engine';
import { scheduleToPersist } from '@/src/data/schedule-sync';
import { createStudyTaskId, mergeStudyTasks, studyTaskToEntity } from '@/src/data/study-task-sync';
import { themes, type ThemeMode, type ThemeTokens } from '@/src/ui/theme';
import type {
  AppPrefsV2, CampusProfileV2, CustomPhrase, CustomPhraseKind, EvolutionProposal,
  L3AtomicMemory, ManualCourseInput, MobilityProfile, PersonalBackupSnapshotV2, RestRules,
  ActiveTripExecution, DayOverride, EpisodicSample, EpisodicSampleSummary, EventCredential, IncidentRecoveryOption,
  TripStopState, UnifiedEvent, ScheduledBlock, ScheduleUndoEntry, SyncV2Conflict,
} from '@/src/domain/contracts';
import { DEFAULT_MOBILITY_PROFILES, SG_V2_STORAGE_KEYS } from '@/src/domain/contracts';
import { computeShortestPathV2, createCustomCampusProfileV2, DEFAULT_CAMPUS_PROFILES_V2, resolveCampusV2ToPlannerEdges } from '@/src/domain/campus-v2';
import { normalizeIsoDate, type ScheduleCourse } from '@/src/domain/schedule-intelligence';
import { createManualCourse as buildManualCourse, upsertManualCourseInCatalog } from '@/src/domain/schedule-file';
import { advanceTwoBeatTrip, ratioToSpeed, speedToRatio, upsertMobilityProfile, removeMobilityProfile, type AdvanceTwoBeatTripResult, type TripExecutionEvent } from '@/src/domain/mobility-v2';
import { buildActiveTripExecutionFromConfirmed, getTripTelemetry } from '@/src/domain/trip-v2';
import { computeLiveScheduleSnapshot, type LiveFocusSession, type LiveScheduleSnapshot } from '@/src/domain/live-schedule-v2';
import {
  DEFAULT_APP_PREFS_V2, DEFAULT_REST_RULES, loadAppPrefsV2, saveAppPrefsV2,
  loadRestRules, saveRestRules, loadCampusesV2, saveCampusesV2,
  loadCampusTombstones, saveCampusTombstones,
  loadMobilityProfiles, saveMobilityProfiles, loadMobilityTombstones, saveMobilityTombstones,
  loadScheduleUndoLog, saveScheduleUndoLog, loadEventsInitialized, saveEventsInitialized,
  undoPlannedScheduleBatch,
  loadL3Memories, saveL3Memories,
  loadDayOverrides, saveDayOverrides,
  loadEvolutionProposals, saveEvolutionProposals, listCustomPhrases,
  upsertCustomPhrase as persistCustomPhrase, deleteCustomPhrase,
  savePresetPhrase as persistPresetPhrase, setPresetPhraseDeleted as persistPresetPhraseDeleted,
  restoreDefaultPhrases as persistRestoreDefaultPhrases, listPresetPhraseRecords,
  type PresetPhraseRecord,
  listEvents, upsertEvent, deleteEvent, listScheduledBlocks, upsertScheduledBlock,
  completeFocusSession as persistCompleteFocusSession,
  deleteScheduledBlock, listEpisodicSamples, loadActiveTripExecution, saveActiveTripExecution, recordEpisodicSample,
  deleteEpisodicSample, clearEpisodicSamples, synchronizeStoredV2, type ClearEpisodicSampleOptions,
  setEventCompleted as persistEventCompleted,
  replaceScheduledBlocksForDate as persistScheduledBlocksForDate,
} from '@/src/data/v2-store';
import {
  computeDayGapsV2, findMatchingGapV2, insertEmergencyAndBumpBlocks,
  normalizeRestRulesLunchV2, placeEventBlockInGap, removeScheduledBlock,
  type DayGapSlot, type PlaceBlockOptions, type PlaceBlockResult,
} from '@/src/domain/slots-v2';
import {
  applyAcceptedEvolutionProposal, clearL3Memories, generateEvolutionProposalsFromSamples,
  removeL3Memory, summarizeEpisodicSamples, upsertL3Memory, type UpsertL3MemoryInput,
} from '@/src/domain/evolution-v2';
import { buildOfflineReminderPlan, type OfflineReminder } from '@/src/domain/reminders-v2';
import { syncOfflineRemindersToDevice, type ReminderSyncResult } from '@/src/data/local-reminders';

export type ArrangementDraft = {
  stage: 1 | 2 | 3;
  start: string;
  goal: string;
  now: string;
  classTime: string;
  buffer: number;
  tasks: CampusTask[];
  selectedTaskIds: string[];
  scheduleDays: number[];
  scheduleValidFrom: string;
  scheduleValidTo: string;
};

export type ConfirmedTrip = {
  id: string;
  snapshot: CampusSnapshot;
  plan: RoutePlan;
  confirmedAt: string;
  completedTaskIds: string[];
  date: string;
  revision: number;
  closed: boolean;
  allTasks: CampusTask[];
  sources: Record<string, unknown>;
};

export type PendingTripReview = {
  entityId: string;
  snapshot: Record<string, unknown>;
  review: TripReview | null;
  error: string | null;
};

export type SyncStatus = 'loading' | 'unpaired' | 'offline' | 'syncing' | 'synced' | 'conflict';
export type SchedulePrefill = Partial<Pick<ArrangementDraft, 'start' | 'goal' | 'now' | 'classTime' | 'buffer'>> & { date?: string; task?: CampusTask };

export type PlanEntryMode = 'events' | 'route';

type IncidentRecoveryCandidate = {
  option: IncidentRecoveryOption;
  snapshot: CampusSnapshot | null;
  plan: RoutePlan | null;
  mobility: MobilityProfile;
};

function buildIncidentRecoveryCandidates(
  campus: CampusProfileV2,
  execution: ActiveTripExecution,
  incidentMinutes: number,
  profiles: readonly MobilityProfile[],
  now: Date,
): IncidentRecoveryCandidate[] {
  if (!Number.isInteger(incidentMinutes) || incidentMinutes < 0) throw new Error('突发耗时必须是非负整数分钟。');
  const currentMobility = profiles.find((profile) => profile.id === execution.mobilityId);
  if (!currentMobility) throw new Error('行程所用通行方式已不可用。');
  const telemetry = getTripTelemetry(campus, currentMobility, execution, now);
  const remainingSnapshot: CampusSnapshot = {
    ...telemetry.remainingSnapshot,
    now: telemetry.remainingSnapshot.now + incidentMinutes,
  };
  const baseline = plan(remainingSnapshot);
  const baselineErrors = baseline.status === 'ok' ? audit(remainingSnapshot, baseline) : [baseline.reason];
  const remainingTaskIds = new Set(remainingSnapshot.tasks.map((task) => task.id));
  const selectedStopIds = execution.plan.stops
    .filter((stop) => remainingTaskIds.has(stop.id))
    .map((stop) => stop.id);
  const fastest = profiles.filter((profile) => profile.id !== currentMobility.id)
    .map((mobility) => {
      const snapshot = {
        ...remainingSnapshot,
        edges: resolveCampusV2ToPlannerEdges(campus, mobility),
      };
      const route = plan(snapshot);
      const errors = route.status === 'ok' ? audit(snapshot, route) : [route.reason];
      return { mobility, snapshot, route, valid: route.status === 'ok' && errors.length === 0 };
    })
    .filter((candidate) => candidate.valid
      && selectedStopIds.every((stopId) => candidate.route.stops.some((stop) => stop.id === stopId))
      && (baseline.status !== 'ok' || (candidate.route.arrival ?? Infinity) < (baseline.arrival ?? Infinity)))
    .sort((left, right) => (left.route.arrival ?? Infinity) - (right.route.arrival ?? Infinity)
      || right.mobility.speedKmh - left.mobility.speedKmh
      || left.mobility.id.localeCompare(right.mobility.id))[0];
  const deferredId = [...execution.plan.stops.slice(execution.currentStopIndex)].reverse()
    .map((stop) => execution.snapshot.tasks.find((task) => task.id === stop.id))
    .find((task) => task && !task.required && remainingSnapshot.tasks.some((item) => item.id === task.id))?.id;
  let deferred: IncidentRecoveryCandidate['snapshot'] = null;
  let deferredPlan: RoutePlan | null = null;
  if (deferredId) {
    deferred = { ...remainingSnapshot, tasks: remainingSnapshot.tasks.filter((task) => task.id !== deferredId) };
    const candidatePlan = plan(deferred);
    const errors = candidatePlan.status === 'ok' ? audit(deferred, candidatePlan) : [candidatePlan.reason];
    const retained = new Set(candidatePlan.stops.map((stop) => stop.id));
    if (candidatePlan.status === 'ok' && errors.length === 0
      && selectedStopIds.filter((id) => id !== deferredId).every((id) => retained.has(id))) {
      deferredPlan = candidatePlan;
    } else {
      deferred = null;
    }
  }
  const goalSnapshot = { ...remainingSnapshot, tasks: [] };
  const goalPlan = plan(goalSnapshot);
  const goalErrors = goalPlan.status === 'ok' ? audit(goalSnapshot, goalPlan) : [goalPlan.reason];
  const validGoalPlan = goalPlan.status === 'ok' && goalErrors.length === 0 ? goalPlan : null;
  const margin = (route: RoutePlan | null) => route?.arrival === null || route?.arrival === undefined
    ? null : remainingSnapshot.deadline - route.arrival;
  const failed = (action: IncidentRecoveryOption['action'], title: string, detail: string): IncidentRecoveryCandidate => ({
    option: { action, title, detail, projectedMarginMin: null },
    snapshot: null,
    plan: null,
    mobility: currentMobility,
  });
  return [
    fastest ? {
      option: {
        action: 'switch_fast_mobility',
        title: '切换更快通行方式',
        detail: `切换${fastest.mobility.name}后，剩余行程预计${margin(fastest.route)! >= 0 ? '准时' : `晚到 ${Math.abs(margin(fastest.route)!)} 分钟`}。`,
        projectedMarginMin: margin(fastest.route),
        recommendedMobilityId: fastest.mobility.id,
      },
      snapshot: fastest.snapshot,
      plan: fastest.route,
      mobility: fastest.mobility,
    } : failed('switch_fast_mobility', '切换更快通行方式', baselineErrors.length
      ? `没有通过路线审计的更快通行方式。${baselineErrors[0]}` : '当前通行方式已满足安排，暂无更快且通过审计的路线。'),
    deferred && deferredPlan && deferredId ? {
      option: {
        action: 'defer_optional_to_pool',
        title: '将一项非必办站点放回待办池',
        detail: `暂缓“${execution.snapshot.tasks.find((task) => task.id === deferredId)?.label ?? deferredId}”后，剩余行程预计${margin(deferredPlan)! >= 0 ? '准时' : `晚到 ${Math.abs(margin(deferredPlan)!)} 分钟`}。`,
        projectedMarginMin: margin(deferredPlan),
        deferredStopIds: [deferredId],
      },
      snapshot: deferred,
      plan: deferredPlan,
      mobility: currentMobility,
    } : failed('defer_optional_to_pool', '将一项非必办站点放回待办池', '没有可暂缓且能保留其余已选站点的审计通过路线。'),
    validGoalPlan ? {
      option: {
        action: 'abort_to_goal',
        title: '放弃顺路站点，直奔终点',
        detail: `直奔${execution.snapshot.goal}预计${margin(validGoalPlan)! >= 0 ? '准时到达' : `晚到 ${Math.abs(margin(validGoalPlan)!)} 分钟`}。`,
        projectedMarginMin: margin(validGoalPlan),
      },
      snapshot: goalSnapshot,
      plan: validGoalPlan,
      mobility: currentMobility,
    } : failed('abort_to_goal', '放弃顺路站点，直奔终点', '直达终点的路线未通过审计，或校园路网中没有可达路径。'),
  ];
}

function replanActiveExecutionForMobility(
  campus: CampusProfileV2,
  execution: ActiveTripExecution,
  mobility: MobilityProfile,
  now: Date,
): ActiveTripExecution {
  if (execution.phase === 'class' || execution.phase === 'finish') {
    return { ...execution, mobilityId: mobility.id, updatedAt: now.toISOString() };
  }
  const telemetry = getTripTelemetry(campus, mobility, execution, now);
  const snapshot = {
    ...telemetry.remainingSnapshot,
    edges: resolveCampusV2ToPlannerEdges(campus, mobility),
  };
  const route = plan(snapshot);
  const errors = route.status === 'ok' ? audit(snapshot, route) : [route.reason];
  if (route.status !== 'ok' || errors.length > 0) throw new Error(errors[0] ?? route.reason);
  const remainingIds = new Set(snapshot.tasks.map((task) => task.id));
  const selectedIds = execution.plan.stops
    .filter((stop) => remainingIds.has(stop.id))
    .map((stop) => stop.id);
  const nextIds = new Set(route.stops.map((stop) => stop.id));
  if (!selectedIds.every((stopId) => nextIds.has(stopId))) {
    throw new Error('切换通行方式会暂缓当前站点，请先选择突发插单恢复方案。');
  }
  const previousById = new Map(execution.stops.map((stop) => [stop.stopId, stop]));
  const rebuilt = buildActiveTripExecutionFromConfirmed(campus, mobility, snapshot, route, {});
  const routeStops = rebuilt.stops.map((stop) => {
    const previous = previousById.get(stop.stopId);
    return previous?.status === 'handling'
      ? { ...stop, status: 'handling' as const, actualArriveIso: previous.actualArriveIso, credential: previous.credential }
      : previous?.credential ? { ...stop, credential: previous.credential } : stop;
  });
  const history = execution.stops.filter((stop) => stop.status === 'cleared' || stop.status === 'skipped')
    .filter((stop) => !routeStops.some((candidate) => candidate.stopId === stop.stopId))
    .map((stop) => ({ ...stop }));
  const currentIndex = routeStops.findIndex((stop) => stop.status === 'handling' || stop.status === 'traveling' || stop.status === 'pending');
  return {
    ...rebuilt,
    tripId: execution.tripId,
    campusId: execution.campusId,
    mobilityId: mobility.id,
    phase: currentIndex < 0 ? 'travel' : routeStops[currentIndex].status === 'handling' ? 'handle' : 'travel',
    currentStopIndex: currentIndex < 0 ? routeStops.length : currentIndex,
    legStartedAtIso: now.toISOString(),
    snapshot,
    plan: route,
    stops: [...routeStops, ...history],
    isIncidentActive: execution.isIncidentActive,
    updatedAt: now.toISOString(),
  };
}

function campusNodeIdForPlace(campus: CampusProfileV2 | undefined, place: string): string | null {
  return campus?.nodes.find((node) => node.id === place || node.code === place || node.name === place
    || node.aliases.includes(place))?.id ?? null;
}

type AppState = {
  eventsV2: UnifiedEvent[];
  upsertEventV2: (event: UnifiedEvent) => Promise<void>;
  deleteEventV2: (id: string) => Promise<void>;
  setEventCompletedV2: (id: string, completed: boolean) => Promise<void>;
  completeFocusSessionV2: (input: { eventId: string; date: string; blockId?: string | null; recordSample: boolean; sample?: Omit<EpisodicSample, 'isOutlier'> & { isOutlier?: boolean } }) => Promise<unknown>;
  scheduledBlocks: ScheduledBlock[];
  scheduleUndoLog: ScheduleUndoEntry[];
  eventsInitialized: boolean;
  placeBlockInGapV2: (event: UnifiedEvent, gap: DayGapSlot, options?: PlaceBlockOptions) => Promise<PlaceBlockResult>;
  removeScheduledBlockV2: (id: string) => Promise<void>;
  replaceScheduledBlocksForDateV2: (date: string, blocks: ScheduledBlock[]) => Promise<void>;
  syncDateBlocksV2: (date: string, blocks: ScheduledBlock[], expectedCampusId?: string, acceptVersion?: () => boolean, recordVersion?: () => void) => Promise<ScheduledBlock[]>;
  commitAutoScheduleV2: (date: string, autoBlocks: ScheduledBlock[], label?: string, expectedCampusId?: string) => Promise<{ blocks: ScheduledBlock[]; undoEntry: ScheduleUndoEntry }>;
  undoScheduleOpV2: (opId?: string) => Promise<{ undoneOpId: string; date: string; blocks: ScheduledBlock[] }>;
  refreshScheduleDataV2: () => Promise<void>;
  bumpBlocksForEmergencyV2: (date: string, startMin: number, endMin: number) => Promise<string[]>;
  dayOverrides: DayOverride[];
  backupRestoreRevision: number;
  setDayOverrideV2: (override: DayOverride) => Promise<void>;
  clearDayOverrideV2: (date: string, courseKey: string, campusId?: string) => Promise<void>;
  reconcileScheduledBlocksForDateV2: (date: string) => Promise<void>;
  planEntryMode: PlanEntryMode;
  setPlanEntryMode: (mode: PlanEntryMode) => Promise<void>;
  themeMode: ThemeMode;
  setThemeMode: (mode: ThemeMode) => void;
  prefsV2: AppPrefsV2;
  updatePrefsV2: (updates: Partial<AppPrefsV2>) => Promise<void>;
  campusesV2: CampusProfileV2[];
  activeCampusV2: CampusProfileV2;
  selectCampusV2: (id: string) => Promise<void>;
  createCampusV2: (input: { school: string; name: string; short?: string; startName?: string; goalName?: string }) => Promise<CampusProfileV2>;
  deleteCampusV2: (id: string) => Promise<{ activeCampusId: string; campuses: CampusProfileV2[]; courseCatalog: ScheduleCourse[] }>;
  saveCampusV2: (campus: CampusProfileV2, options?: { updateOnly?: boolean; isCurrent?: () => boolean }) => Promise<void>;
  updateActiveCampusV2: (updates: Partial<CampusProfileV2>) => Promise<void>;
  mobilityProfiles: MobilityProfile[];
  activeMobilityProfile: MobilityProfile;
  selectMobilityProfile: (id: string) => Promise<void>;
  upsertMobilityProfileV2: (profile: MobilityProfile) => Promise<void>;
  deleteMobilityProfileV2: (id: string) => Promise<{ activeMobilityId: string; profiles: MobilityProfile[] }>;
  restRules: RestRules;
  updateRestRules: (updates: Partial<RestRules>) => Promise<void>;
  l3Memories: L3AtomicMemory[];
  evolutionProposals: EvolutionProposal[];
  resolveEvolutionProposal: (id: string, decision: 'accepted' | 'rejected') => Promise<void>;
  runEvolutionAnalysis: () => Promise<number>;
  upsertL3MemoryV2: (input: UpsertL3MemoryInput) => Promise<void>;
  removeL3MemoryV2: (id: string) => Promise<void>;
  clearL3MemoriesV2: () => Promise<void>;
  offlineReminders: OfflineReminder[];
  syncOfflineRemindersNow: () => Promise<ReminderSyncResult>;
  liveScheduleSnapshot: LiveScheduleSnapshot;
  syncFocusForLive: (session: LiveFocusSession | null) => void;
  syncLiveScheduleNow: (prefs?: Partial<AppPrefsV2>) => Promise<void>;
  courseCatalog: ScheduleCourse[];
  saveCourseCatalog: (courses: ScheduleCourse[], campusId?: string, options?: CatalogWriteOptions) => Promise<ScheduleCourse[]>;
  addManualCourse: (input: ManualCourseInput) => Promise<void>;
  removeCourseAt: (index: number) => Promise<void>;
  customPhrases: CustomPhrase[];
  addCustomPhrase: (kind: CustomPhraseKind, text: string) => Promise<void>;
  removeCustomPhrase: (id: string) => Promise<void>;
  savePresetPhrase: (input: { id?: string; kind?: CustomPhraseKind; text: string }) => Promise<PresetPhraseRecord[]>;
  setPresetPhraseDeleted: (id: string, deleted: boolean) => Promise<PresetPhraseRecord[]>;
  deletePresetPhrase: (id: string) => Promise<PresetPhraseRecord[]>;
  restoreDefaultPhrases: (kind?: CustomPhraseKind) => Promise<PresetPhraseRecord[]>;
  episodicSampleCount: number;
  episodicSamples: EpisodicSample[];
  episodicSampleSummary: EpisodicSampleSummary;
  listEpisodicSamplesV2: (filters?: { campusId?: string }) => Promise<EpisodicSample[]>;
  deleteEpisodicSampleV2: (id: string) => Promise<{ deleted: boolean; sampleSummary: EpisodicSampleSummary }>;
  clearEpisodicSamplesV2: (options?: ClearEpisodicSampleOptions) => Promise<{ deletedCount: number; sampleSummary: EpisodicSampleSummary }>;
  recordEpisodicSampleV2: (sample: Omit<EpisodicSample, 'isOutlier'> & { isOutlier?: boolean }) => Promise<void>;
  v2Ready: boolean;
  v2Error: string | null;
  exportPersonalBackupJson: () => Promise<string>;
  importPersonalBackupJson: (json: string) => Promise<void>;
  draft: ArrangementDraft;
  updateDraft: (updates: Partial<ArrangementDraft>) => void;
  activePreset: CampusPresetId;
  setActivePreset: (preset: CampusPresetId) => void;
  activeCampus: ResolvedCampus;
  customCampuses: CustomCampus[];
  selectCampus: (id: CampusId) => void;
  saveCustomCampus: (campus: CustomCampus) => void;
  mergeCampusPatch: (patch: { places: CampusPlaceEntry[]; edges: CampusEdgeEntry[] }) => void;
  upsertCampusPlace: (place: CampusPlaceEntry) => void;
  upsertCampusEdge: (edge: CampusEdgeEntry) => void;
  removeCampusPlace: (name: string) => void;
  updateCampusPeriodSchedule: (schedule: PeriodSchedule) => void;
  importSharedCampus: (json: string) => void;
  exportActiveCampusJson: () => string | null;
  lastAgentTrace: AgentTraceReport | null;
  setLastAgentTrace: (trace: AgentTraceReport | null) => void;
  mobility: MobilityMode;
  setMobility: (mode: MobilityMode) => void;
  prefillDraft: SchedulePrefill | null;
  setPrefillDraft: (prefill: SchedulePrefill | null) => void;
  updateSchedule: (updates: Partial<Pick<ArrangementDraft, 'classTime' | 'goal' | 'scheduleDays' | 'scheduleValidFrom' | 'scheduleValidTo'>>) => void;
  addTask: (task: CampusTask) => void;
  confirmedTrip: ConfirmedTrip | null;
  activeTripExec: ActiveTripExecution | null;
  standbyOriginNodeId: string | null;
  setStandbyOriginNodeId: (nodeId: string | null) => Promise<void>;
  startTripExecution: (execution: ActiveTripExecution) => Promise<void>;
  advanceTripExecution: (event: TripExecutionEvent, stopId?: string) => Promise<AdvanceTwoBeatTripResult | null>;
  updateStopCredential: (stopId: string, credential: EventCredential, nodeId?: string) => Promise<void>;
  getIncidentRecoveryOptions: (incidentMinutes: number) => IncidentRecoveryOption[];
  markTripIncidentActive: () => Promise<void>;
  applyIncidentRecovery: (option: IncidentRecoveryOption, incidentMinutes: number) => Promise<void>;
  clearTripExecution: () => Promise<void>;
  pendingTripReview: PendingTripReview | null;
  confirmTripRouteReview: () => Promise<void>;
  confirmTrip: (snapshot: CampusSnapshot, plan: RoutePlan) => void;
  updateConfirmedTripRoute: (snapshot: CampusSnapshot, plan: RoutePlan) => void;
  addQueueDelay: (taskId: string, minutes: number) => void;
  clearTrip: () => void;
  completeStop: (taskId: string) => void;
  syncStatus: SyncStatus;
  syncError: string | null;
  conflictCount: number;
  syncNow: () => Promise<void>;
  pair: (qrText: string, deviceName?: string, signal?: AbortSignal) => Promise<void>;
  unpair: () => Promise<void>;
  refreshConflicts: () => Promise<number>;
  listConflictsV2: () => Promise<SyncV2Conflict[]>;
  refreshLocalState: () => Promise<void>;
  refreshV2BusinessState: () => Promise<void>;
  resolveConflict: (conflictId: string, choice: 'local' | 'desktop') => Promise<void>;
  resolveConflictV2: (conflictId: string, body: { expectedRevision: number; choice: 'keep_current' | 'apply_incoming' | 'use_merged'; mergedPayload?: unknown }) => Promise<Record<string, unknown>>;
};

const AppStateContext = createContext<AppState | null>(null);

function legacyCampusIdForV2(id: string): CampusId {
  return `custom:v2-${id}`;
}

function v2CampusIdForLegacy(id: CampusId): string | null {
  if (id === 'real_jlu_qianwei') return 'jlu_south';
  if (id === 'real_thu') return 'thu_main';
  if (id === 'default_demo') return 'custom_blank';
  return id.startsWith('custom:v2-') ? id.slice('custom:v2-'.length) : null;
}

function legacyCustomCampusForV2(campus: CampusProfileV2): CustomCampus {
  const kind = (value: CampusProfileV2['nodes'][number]['kind']): CampusPlaceEntry['kind'] =>
    value === 'depot' ? 'parcel' : value === 'canteen' ? 'food'
      : value === 'library' ? 'other' : value;
  const start = campus.nodes.find((node) => node.id === campus.defaultStartNodeId)?.name ?? '';
  const goal = campus.nodes.find((node) => node.id === campus.defaultGoalNodeId)?.name ?? '';
  return {
    id: `custom:v2-${campus.id}`,
    name: `${campus.school} ${campus.name}`.trim(),
    schoolName: campus.school,
    campusName: campus.name,
    places: campus.nodes.map((node) => ({ name: node.name, kind: kind(node.kind), aliases: [...node.aliases] })),
    edges: campus.edges.filter((edge) => edge.attr !== 'blocked').map((edge) => ({
      from: campus.nodes.find((node) => node.id === edge.from)?.name ?? '',
      to: campus.nodes.find((node) => node.id === edge.to)?.name ?? '',
      walkMinutes: edge.walkMin,
    })).filter((edge) => edge.from && edge.to),
    periodSchedule: { ...campus.periodSchedule, periods: campus.periodSchedule.periods.map((period) => ({ ...period })) },
    defaultStart: start,
    defaultGoal: goal,
    defaultBuffer: 10,
  };
}

function oldCampusForV2(campus: CampusProfileV2): CustomCampus {
  return { ...legacyCustomCampusForV2(campus), id: `custom:v2-${campus.id}` };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isClockValue(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) return false;
  const minute = parseClock(value);
  return minute !== null && minute >= 0 && minute < 1440;
}

function isBackupCampus(value: unknown): value is CampusProfileV2 {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id
      || typeof value.school !== 'string' || typeof value.name !== 'string' || typeof value.short !== 'string'
      || typeof value.defaultStartNodeId !== 'string' || typeof value.defaultGoalNodeId !== 'string'
      || typeof value.updatedAt !== 'string' || !Array.isArray(value.nodes) || !value.nodes.length
      || !Array.isArray(value.edges) || !isRecord(value.periodSchedule)
      || typeof value.periodSchedule.id !== 'string' || typeof value.periodSchedule.name !== 'string'
      || !Array.isArray(value.periodSchedule.periods) || !value.periodSchedule.periods.length) return false;
  const nodeIds = new Set<string>();
  for (const rawNode of value.nodes) {
    if (!isRecord(rawNode) || typeof rawNode.id !== 'string' || !rawNode.id || nodeIds.has(rawNode.id)
        || typeof rawNode.name !== 'string' || !rawNode.name
        || typeof rawNode.code !== 'string' || !['teaching', 'dorm', 'library', 'canteen', 'depot'].includes(String(rawNode.kind))
        || ![rawNode.x, rawNode.y, rawNode.w, rawNode.d, rawNode.h].every((number) => typeof number === 'number' && Number.isFinite(number))
        || typeof rawNode.open !== 'string' || typeof rawNode.peakQueue !== 'string'
        || !Array.isArray(rawNode.aliases) || rawNode.aliases.some((alias) => typeof alias !== 'string')) return false;
    nodeIds.add(rawNode.id);
  }
  if (!nodeIds.has(value.defaultStartNodeId) || !nodeIds.has(value.defaultGoalNodeId)) return false;
  const edgeIds = new Set<string>();
  for (const rawEdge of value.edges) {
    if (!isRecord(rawEdge) || typeof rawEdge.id !== 'string' || edgeIds.has(rawEdge.id)
        || typeof rawEdge.from !== 'string' || typeof rawEdge.to !== 'string'
        || !nodeIds.has(rawEdge.from) || !nodeIds.has(rawEdge.to) || rawEdge.from === rawEdge.to
        || typeof rawEdge.walkMin !== 'number' || !Number.isFinite(rawEdge.walkMin) || rawEdge.walkMin < .5
        || (rawEdge.bikeMin !== undefined && (typeof rawEdge.bikeMin !== 'number' || !Number.isFinite(rawEdge.bikeMin) || rawEdge.bikeMin < 0))
        || (rawEdge.manualWalk !== undefined && typeof rawEdge.manualWalk !== 'boolean')
        || !['normal', 'stairs', 'blocked'].includes(String(rawEdge.attr)) || typeof rawEdge.label !== 'string') return false;
    edgeIds.add(rawEdge.id);
  }
  if (value.periodConfig !== undefined
      && (!isRecord(value.periodConfig) || typeof value.periodConfig.periodCount !== 'number'
        || !Number.isInteger(value.periodConfig.periodCount)
        || value.periodConfig.periodCount < 1 || value.periodConfig.periodCount > 30
        || typeof value.periodConfig.afternoonStart !== 'string' || !isClockValue(value.periodConfig.afternoonStart)
        || typeof value.periodConfig.eveningStart !== 'string' || !isClockValue(value.periodConfig.eveningStart)
        || value.periodConfig.detectedFromSource !== true)) return false;
  return value.periodSchedule.periods.every((rawPeriod) => isRecord(rawPeriod)
    && isClockValue(rawPeriod.startTime) && isClockValue(rawPeriod.endTime)
    && parseClock(rawPeriod.startTime)! < parseClock(rawPeriod.endTime)!);
}

function parsePersonalBackup(value: unknown): (PersonalBackupSnapshotV2 & { courseCatalog?: ScheduleCourse[]; courseCatalogsByCampus?: Record<string, ScheduleCourse[]> }) {
  if (!isRecord(value) || value.schemaVersion !== 2 || typeof value.exportedAt !== 'string'
      || !isRecord(value.prefs) || !isRecord(value.restRules)
      || !Array.isArray(value.campuses) || !value.campuses.length || !value.campuses.every(isBackupCampus)
      || !Array.isArray(value.mobilityProfiles) || !value.mobilityProfiles.length
      || !Array.isArray(value.dayOverrides) || !Array.isArray(value.events)
      || !Array.isArray(value.scheduledBlocks) || !Array.isArray(value.l3Memories)
      || !Array.isArray(value.evolutionProposals) || !Array.isArray(value.customPhrases)) {
    throw new Error('个人备份格式无效，数据未导入。');
  }
  const prefs = value.prefs as unknown as AppPrefsV2;
  const rest = value.restRules as unknown as RestRules;
  const campuses = value.campuses as CampusProfileV2[];
  const profiles = value.mobilityProfiles as MobilityProfile[];
  if (!['day', 'night'].includes(prefs.theme) || !['full', 'calm', 'off'].includes(prefs.motion)
      || !['2d', '2.5d'].includes(prefs.mapView) || !['summer', 'winter'].includes(prefs.season)
      || ![prefs.haptic, prefs.sound, prefs.notifications, prefs.guideDismissed].every((flag) => typeof flag === 'boolean')
      || typeof prefs.periodShiftMin !== 'number' || typeof prefs.minGapThresholdMin !== 'number'
      || !campuses.some((campus) => campus.id === prefs.activeCampusId)
      || !profiles.some((profile) => profile.id === prefs.activeMobilityId)) throw new Error('备份偏好或活动档案引用无效。');
  if (!['relaxed', 'balanced', 'sprint'].includes(rest.pressure)
      || !isClockValue(rest.lunchStart) || !isClockValue(rest.lunchEnd)
      || !isClockValue(rest.quietStart) || !isClockValue(rest.quietEnd)
      || !Number.isInteger(rest.maxConsecutiveBlocks) || rest.maxConsecutiveBlocks < 1) throw new Error('备份休息规则无效。');
  if (profiles.some((profile) => !isRecord(profile) || typeof profile.id !== 'string' || !profile.id
      || typeof profile.name !== 'string' || typeof profile.short !== 'string'
      || typeof profile.speedKmh !== 'number' || profile.speedKmh <= 0
      || typeof profile.ratio !== 'number' || profile.ratio <= 0
      || typeof profile.overheadMin !== 'number' || !Number.isInteger(profile.overheadMin) || profile.overheadMin < 0
      || typeof profile.allowStairs !== 'boolean')) throw new Error('备份通行方式资料无效。');
  if (value.l3Memories.length > 15 || value.l3Memories.some((memory) => !isRecord(memory)
      || typeof memory.id !== 'string' || !['SUPERVISOR', 'MAPPER', 'ESTIMATOR', 'PLANNER'].includes(String(memory.scope))
      || typeof memory.topicKey !== 'string' || typeof memory.text !== 'string' || typeof memory.updatedAt !== 'string')
      || value.l3Memories.reduce((sum, memory) => sum + (isRecord(memory) && typeof memory.text === 'string' ? memory.text.length : 0), 0) > 350) {
    throw new Error('备份 L3 记忆超出条数或字数上限。');
  }
  if (value.dayOverrides.some((item) => !isRecord(item) || typeof item.id !== 'string' || typeof item.courseKey !== 'string'
      || typeof item.date !== 'string' || !['cancel', 'room_change', 'online'].includes(String(item.kind)))) throw new Error('备份单日覆盖资料无效。');
  if (value.events.some((item) => !isRecord(item) || typeof item.id !== 'string' || typeof item.title !== 'string'
      || !['cycle', 'ddl', 'fixed', 'habit', 'errand'].includes(String(item.category)))) throw new Error('备份事件资料无效。');
  if (value.scheduledBlocks.some((item) => !isRecord(item) || typeof item.id !== 'string'
      || typeof item.eventId !== 'string' || typeof item.date !== 'string' || typeof item.startMin !== 'number'
      || typeof item.endMin !== 'number')) throw new Error('备份积木资料无效。');
  if (value.evolutionProposals.some((item) => !isRecord(item) || typeof item.id !== 'string'
      || !['speed_calibration', 'peak_queue', 'schedule_habit', 'place_alias'].includes(String(item.kind))
      || !['pending', 'accepted', 'rejected'].includes(String(item.status)) || typeof item.payloadJson !== 'string')) {
    throw new Error('备份进化提案资料无效。');
  }
  if (value.customPhrases.some((item) => !isRecord(item) || typeof item.id !== 'string'
      || !['incident', 'lazy'].includes(String(item.kind)) || typeof item.text !== 'string'
      || typeof item.createdAt !== 'string')) throw new Error('备份自定义短语资料无效。');
  if (value.courseCatalog !== undefined && (!Array.isArray(value.courseCatalog)
      || value.courseCatalog.some((item) => !isRecord(item) || typeof item.title !== 'string'
        || !Array.isArray(item.weekdays) || typeof item.time !== 'number' || typeof item.end_time !== 'number'
        || typeof item.place !== 'string'))) throw new Error('备份课程目录无效。');
  if (value.courseCatalogsByCampus !== undefined && (!isRecord(value.courseCatalogsByCampus)
      || Object.values(value.courseCatalogsByCampus).some((catalog) => !Array.isArray(catalog)
        || catalog.some((course) => !isRecord(course) || typeof course.title !== 'string' || !Array.isArray(course.weekdays))))) {
    throw new Error('备份中的多校区课表格式无效。');
  }
  return value as unknown as PersonalBackupSnapshotV2 & { courseCatalog?: ScheduleCourse[]; courseCatalogsByCampus?: Record<string, ScheduleCourse[]> };
}

function initialDraft(): ArrangementDraft {
  const now = currentClock();
  const today = new Date();
  const monday = new Date(today);
  monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const dateText = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const semesterEnd = new Date(today);
  semesterEnd.setMonth(today.getMonth() + 5);
  const preset = getCampusPreset('real_jlu_qianwei');
  return {
    stage: 1,
    start: preset.defaultStart,
    goal: preset.defaultGoal,
    now,
    classTime: '13:00',
    buffer: 10,
    tasks: preset.tasks,
    selectedTaskIds: preset.tasks.map((task) => task.id),
    scheduleDays: [1, 2, 3, 4, 5],
    scheduleValidFrom: dateText(monday),
    scheduleValidTo: dateText(semesterEnd),
  };
}

export function AppStateProvider({ children }: { children: ReactNode }) {
  const [eventsV2, setEventsV2] = useState<UnifiedEvent[]>([]);
  const [eventsInitialized, setEventsInitialized] = useState(false);
  const [scheduledBlocks, setScheduledBlocks] = useState<ScheduledBlock[]>([]);
  const [scheduleUndoLog, setScheduleUndoLog] = useState<ScheduleUndoEntry[]>([]);
  const [dayOverrides, setDayOverrides] = useState<DayOverride[]>([]);
  const [backupRestoreRevision, setBackupRestoreRevision] = useState(0);
  const [planEntryMode, setPlanEntryModeState] = useState<PlanEntryMode>('events');
  const [themeMode, setThemeModeState] = useState<ThemeMode>('day');
  const [prefsV2, setPrefsV2] = useState<AppPrefsV2>(DEFAULT_APP_PREFS_V2);
  const [campusesV2, setCampusesV2] = useState<CampusProfileV2[]>(DEFAULT_CAMPUS_PROFILES_V2);
  const [campusTombstones, setCampusTombstones] = useState<string[]>([]);
  const [activeCampusV2Id, setActiveCampusV2Id] = useState(DEFAULT_APP_PREFS_V2.activeCampusId);
  const [mobilityProfiles, setMobilityProfiles] = useState<MobilityProfile[]>([...DEFAULT_MOBILITY_PROFILES]);
  const [mobilityTombstones, setMobilityTombstones] = useState<string[]>([]);
  const [activeMobilityId, setActiveMobilityId] = useState(DEFAULT_APP_PREFS_V2.activeMobilityId);
  const [restRules, setRestRules] = useState<RestRules>(DEFAULT_REST_RULES);
  const [l3Memories, setL3Memories] = useState<L3AtomicMemory[]>([]);
  const [evolutionProposals, setEvolutionProposals] = useState<EvolutionProposal[]>([]);
  const [customPhrases, setCustomPhrases] = useState<CustomPhrase[]>([]);
  const [courseCatalog, setCourseCatalog] = useState<ScheduleCourse[]>([]);
  const [episodicSamples, setEpisodicSamples] = useState<EpisodicSample[]>([]);
  const [episodicSampleCount, setEpisodicSampleCount] = useState(0);
  const [v2Ready, setV2Ready] = useState(false);
  const [v2Error, setV2Error] = useState<string | null>(null);
  const [draft, setDraft] = useState(initialDraft);
  const draftRef = useRef(draft);
  const [activePreset, setActivePresetState] = useState<CampusPresetId>('real_jlu_qianwei');
  const [activeCampusId, setActiveCampusId] = useState<CampusId>('real_jlu_qianwei');
  const [customCampuses, setCustomCampuses] = useState<CustomCampus[]>([]);
  const [lastAgentTrace, setLastAgentTrace] = useState<AgentTraceReport | null>(null);
  const [mobility, setMobilityState] = useState<MobilityMode>('walk');
  const [prefillDraft, setPrefillDraft] = useState<SchedulePrefill | null>(null);
  const [confirmedTrip, setConfirmedTrip] = useState<ConfirmedTrip | null>(null);
  const [activeTripExec, setActiveTripExec] = useState<ActiveTripExecution | null>(null);
  const [liveFocusSession, setLiveFocusSession] = useState<LiveFocusSession | null>(null);
  const [liveNow, setLiveNow] = useState(() => Date.now());
  const [standbyOrigins, setStandbyOrigins] = useState<Record<string, string>>({});
  const [pendingTripReview, setPendingTripReview] = useState<PendingTripReview | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('loading');
  const [syncError, setSyncError] = useState<string | null>(null);
  const [conflictCount, setConflictCount] = useState(0);
  const [ready, setReady] = useState(false);
  const [isAppActive, setIsAppActive] = useState(() => (NativeAppState.currentState ?? 'active') === 'active');
  const initialSyncDoneRef = useRef(false);
  const credentialsRef = useRef<SyncCredentials | null>(null);
  const deviceIdRef = useRef('');
  const scheduleIdRef = useRef<string | null>(null);
  const scheduleSnapshotRef = useRef<Record<string, unknown> | null>(null);
  const scheduleDirtyRef = useRef(false);
  const profileDirtyRef = useRef(false);
  const tasksDirtyRef = useRef(false);
  const syncInProgress = useRef<Promise<void> | null>(null);
  const v2LoadGateRef = useRef<Promise<void> | null>(null);
  const resolveV2LoadRef = useRef<() => void>(() => undefined);
  const v2MutationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const liveFocusSessionRef = useRef<LiveFocusSession | null>(liveFocusSession);
  const liveSyncQueueRef = useRef<Promise<void>>(Promise.resolve());
  const liveSyncVersionRef = useRef(0);
  const prefsV2Ref = useRef(prefsV2);
  const eventsV2Ref = useRef(eventsV2);
  const eventsInitializedRef = useRef(eventsInitialized);
  const scheduledBlocksRef = useRef(scheduledBlocks);
  const scheduleUndoLogRef = useRef(scheduleUndoLog);
  const dayOverridesRef = useRef(dayOverrides);
  const planEntryModeRef = useRef(planEntryMode);
  const campusesV2Ref = useRef(campusesV2);
  const campusTombstonesRef = useRef(campusTombstones);
  const activeCampusV2IdRef = useRef(activeCampusV2Id);
  const mobilityProfilesRef = useRef(mobilityProfiles);
  const mobilityTombstonesRef = useRef(mobilityTombstones);
  const activeMobilityIdRef = useRef(activeMobilityId);
  const restRulesRef = useRef(restRules);
  const l3MemoriesRef = useRef(l3Memories);
  const evolutionProposalsRef = useRef(evolutionProposals);
  const customPhrasesRef = useRef(customPhrases);
  const courseCatalogRef = useRef(courseCatalog);
  const episodicSamplesRef = useRef(episodicSamples);
  const legacyCampusesRef = useRef(customCampuses);
  const tripExecRef = useRef<ActiveTripExecution | null>(null);
  const standbyOriginsRef = useRef<Record<string, string>>({});
  const pendingReviewRef = useRef(false);

  if (!v2LoadGateRef.current) {
    v2LoadGateRef.current = new Promise<void>((resolve) => { resolveV2LoadRef.current = resolve; });
  }

  prefsV2Ref.current = prefsV2;
  liveFocusSessionRef.current = liveFocusSession;
  eventsV2Ref.current = eventsV2;
  eventsInitializedRef.current = eventsInitialized;
  scheduledBlocksRef.current = scheduledBlocks;
  scheduleUndoLogRef.current = scheduleUndoLog;
  dayOverridesRef.current = dayOverrides;
  planEntryModeRef.current = planEntryMode;
  draftRef.current = draft;
  campusesV2Ref.current = campusesV2;
  campusTombstonesRef.current = campusTombstones;
  activeCampusV2IdRef.current = activeCampusV2Id;
  mobilityProfilesRef.current = mobilityProfiles;
  mobilityTombstonesRef.current = mobilityTombstones;
  activeMobilityIdRef.current = activeMobilityId;
  restRulesRef.current = restRules;
  l3MemoriesRef.current = l3Memories;
  evolutionProposalsRef.current = evolutionProposals;
  customPhrasesRef.current = customPhrases;
  courseCatalogRef.current = courseCatalog;
  episodicSamplesRef.current = episodicSamples;
  legacyCampusesRef.current = customCampuses;

  const enqueueV2Mutation = useCallback(<T,>(action: () => Promise<T>) => {
    const operation = v2MutationQueueRef.current
      .then(() => v2LoadGateRef.current)
      .then(action);
    v2MutationQueueRef.current = operation.then(() => undefined, () => undefined);
    return operation;
  }, []);

  const normalizedV2Date = useCallback((date: string) => {
    const normalized = normalizeIsoDate(date, '');
    if (!normalized || normalized !== date) throw new Error('日期必须是有效的 YYYY-MM-DD。');
    return normalized;
  }, []);

  const reconcileDateBlocks = useCallback((date: string, blocks = scheduledBlocksRef.current,
    overrides = dayOverridesRef.current, courses = courseCatalogRef.current): ScheduledBlock[] => {
    const normalizedDate = normalizedV2Date(date);
    const campus = campusesV2Ref.current.find((item) => item.id === activeCampusV2IdRef.current)
      ?? campusesV2Ref.current[0];
    const mobilityProfile = mobilityProfilesRef.current.find((item) => item.id === activeMobilityIdRef.current)
      ?? mobilityProfilesRef.current[0] ?? DEFAULT_MOBILITY_PROFILES[0];
    const gaps = computeDayGapsV2(courses, normalizedDate, overrides, campus, mobilityProfile, {
      bufferMin: draftRef.current.buffer,
      minGapThresholdMin: 0,
      restRules: restRulesRef.current,
    });
    const activeCampusId = campus?.id ?? activeCampusV2IdRef.current;
    const reconciled: ScheduledBlock[] = [];
    const dateBlocks = blocks.filter((block) => block.date === normalizedDate)
      .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin || a.id.localeCompare(b.id));
    for (const block of dateBlocks) {
      if (block.campusId && activeCampusId && block.campusId !== activeCampusId) {
        reconciled.push(block);
        continue;
      }
      if (block.status === 'bumped') {
        reconciled.push(block);
        continue;
      }
      const activeReconciled = reconciled.filter((item) => !item.campusId || !activeCampusId || item.campusId === activeCampusId);
      const matchingGap = findMatchingGapV2(gaps, block, activeReconciled);
      if (matchingGap) {
        const next = { ...block, campusId: block.campusId ?? activeCampusId, gapId: matchingGap.id };
        reconciled.push(next.campusId !== block.campusId || next.gapId !== block.gapId
          ? { ...next, updatedAt: new Date().toISOString() } : next);
      } else if (block.status === 'placed') {
        const next = { ...block, campusId: block.campusId ?? activeCampusId, status: 'bumped' as const };
        reconciled.push({ ...next, updatedAt: new Date().toISOString() });
      } else {
        reconciled.push(block);
      }
    }
    return reconciled;
  }, [normalizedV2Date]);

  const commitBlocksForDate = useCallback(async (date: string, dateBlocks: ScheduledBlock[]) => {
    const normalizedDate = normalizedV2Date(date);
    await persistScheduledBlocksForDate(normalizedDate, dateBlocks);
    const next = [...scheduledBlocksRef.current.filter((block) => block.date !== normalizedDate), ...dateBlocks]
      .sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin || a.id.localeCompare(b.id));
    scheduledBlocksRef.current = next;
    setScheduledBlocks(next);
  }, [normalizedV2Date]);

  const reconcileScheduledBlocksForDateV2 = useCallback((date: string) => enqueueV2Mutation(async () => {
    const normalizedDate = normalizedV2Date(date);
    const before = scheduledBlocksRef.current.filter((block) => block.date === normalizedDate)
      .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin || a.id.localeCompare(b.id));
    const after = reconcileDateBlocks(normalizedDate);
    const unchanged = before.length === after.length
      && before.every((block, index) => JSON.stringify(block) === JSON.stringify(after[index]));
    if (unchanged && before.every((block) => typeof block.updatedAt === 'string'
      && block.updatedAt.trim().length > 0 && Number.isFinite(Date.parse(block.updatedAt)))) return;
    await commitBlocksForDate(normalizedDate, after);
  }), [enqueueV2Mutation, normalizedV2Date, commitBlocksForDate, reconcileDateBlocks]);

  const reconcileAllScheduledDates = useCallback(async (blocks = scheduledBlocksRef.current,
    courses = courseCatalogRef.current) => {
    const dates = [...new Set(blocks.map((block) => block.date))].sort();
    for (const date of dates) {
      const before = blocks.filter((block) => block.date === date)
        .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin || a.id.localeCompare(b.id));
      const after = reconcileDateBlocks(date, blocks, dayOverridesRef.current, courses);
      const unchanged = before.length === after.length
        && before.every((block, index) => JSON.stringify(block) === JSON.stringify(after[index]));
      if (!unchanged || !before.every((block) => typeof block.updatedAt === 'string'
        && block.updatedAt.trim().length > 0 && Number.isFinite(Date.parse(block.updatedAt)))) {
        await commitBlocksForDate(date, after);
      }
      blocks = scheduledBlocksRef.current;
    }
  }, [commitBlocksForDate, reconcileDateBlocks]);

  const reconcileAllScheduledDatesV2 = useCallback(() => enqueueV2Mutation(
    () => reconcileAllScheduledDates(),
  ), [enqueueV2Mutation, reconcileAllScheduledDates]);

  const upsertEventV2 = useCallback((event: UnifiedEvent) => enqueueV2Mutation(async () => {
    if (!eventsInitializedRef.current) {
      await saveEventsInitialized(true);
      eventsInitializedRef.current = true;
      setEventsInitialized(true);
    }
    await upsertEvent(event);
    const next = [...eventsV2Ref.current.filter((item) => item.id !== event.id), event]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    eventsV2Ref.current = next;
    setEventsV2(next);
  }), [enqueueV2Mutation]);

  const deleteEventV2 = useCallback((id: string) => enqueueV2Mutation(async () => {
    if (!eventsInitializedRef.current) {
      await saveEventsInitialized(true);
      eventsInitializedRef.current = true;
      setEventsInitialized(true);
    }
    await deleteEvent(id);
    eventsV2Ref.current = eventsV2Ref.current.filter((event) => event.id !== id);
    setEventsV2(eventsV2Ref.current);
    const nextBlocks = scheduledBlocksRef.current.filter((block) => block.eventId !== id);
    scheduledBlocksRef.current = nextBlocks;
    setScheduledBlocks(nextBlocks);
  }), [enqueueV2Mutation]);

  const setEventCompletedV2 = useCallback((id: string, completed: boolean) => enqueueV2Mutation(async () => {
    await persistEventCompleted(id, completed);
    const existing = eventsV2Ref.current.find((event) => event.id === id);
    if (!existing) return;
    const updated = { ...existing, completed, updatedAt: new Date().toISOString() };
    const next = eventsV2Ref.current.map((event) => event.id === id ? updated : event)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    eventsV2Ref.current = next;
    setEventsV2(next);
    if (completed) {
      const relatedBlocks = scheduledBlocksRef.current.filter((block) => block.eventId === id && block.status === 'placed');
      for (const date of new Set(relatedBlocks.map((block) => block.date))) {
        const dateBlocks = scheduledBlocksRef.current
          .filter((block) => block.date === date)
          .map((block) => block.eventId === id && block.status === 'placed'
            ? { ...block, status: 'done' as const, updatedAt: new Date().toISOString() }
            : block);
        await commitBlocksForDate(date, dateBlocks);
      }
    }
  }), [enqueueV2Mutation, commitBlocksForDate]);

  const completeFocusSessionV2 = useCallback((input: Parameters<typeof persistCompleteFocusSession>[0]) => enqueueV2Mutation(async () => {
    const result = await persistCompleteFocusSession(input);
    eventsV2Ref.current = result.events;
    setEventsV2(result.events);
    scheduledBlocksRef.current = result.scheduledBlocks;
    setScheduledBlocks(result.scheduledBlocks);
    if (input.recordSample) {
      const samples = await listEpisodicSamples();
      episodicSamplesRef.current = samples;
      setEpisodicSamples(samples);
      setEpisodicSampleCount(samples.length);
    }
    return result;
  }), [enqueueV2Mutation]);

  const placeBlockInGapV2 = useCallback((event: UnifiedEvent, gap: DayGapSlot, options?: PlaceBlockOptions) => enqueueV2Mutation(async () => {
    const currentEvent = eventsV2Ref.current.find((item) => item.id === event.id) ?? event;
    if (currentEvent.completed) throw new Error('已完成事件不能再排入空窗。');
    const normalizedDate = normalizedV2Date(gap.date);
    const campus = campusesV2Ref.current.find((item) => item.id === activeCampusV2IdRef.current)
      ?? campusesV2Ref.current[0];
    const mobilityProfile = mobilityProfilesRef.current.find((item) => item.id === activeMobilityIdRef.current)
      ?? mobilityProfilesRef.current[0] ?? DEFAULT_MOBILITY_PROFILES[0];
    const blocks = scheduledBlocksRef.current;
    const currentGap = computeDayGapsV2(courseCatalogRef.current, normalizedDate, dayOverridesRef.current.filter((item) => !item.campusId || item.campusId === activeCampusV2IdRef.current),
      campus, mobilityProfile, {
        bufferMin: draftRef.current.buffer,
        minGapThresholdMin: prefsV2Ref.current.minGapThresholdMin,
        restRules: restRulesRef.current,
      }).find((candidate) => candidate.id === gap.id);
    if (!currentGap) throw new Error('该空窗已变化，请刷新后重新排程。');
    const sameDateBlocks = blocks.filter((block) => block.date === normalizedDate);
    const otherEventParts = blocks.filter((block) => block.eventId === currentEvent.id
      && block.date !== normalizedDate && block.status !== 'bumped')
      .map((block) => ({ ...block, date: normalizedDate, gapId: `prior:${block.date}:${block.gapId}` }));
    const now = new Date();
    const localToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const localMinute = now.getHours() * 60 + now.getMinutes();
    const placementOptions = normalizedDate === localToday && !options?.nowIso
      ? {
          ...options,
          preferredStartMin: Math.max(options?.preferredStartMin ?? currentGap.startMin, localMinute),
          nowIso: `${normalizedDate}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:00.000Z`,
        }
      : options;
    const placed = placeEventBlockInGap(currentEvent, currentGap, [...sameDateBlocks, ...otherEventParts], placementOptions);
    const nowIso = new Date().toISOString();
    const activeCampusId = campus?.id ?? activeCampusV2IdRef.current;
    const occupiedIds = new Set(blocks.map((block) => block.id));
    const result = {
      ...placed,
      placedBlocks: placed.placedBlocks.map((block) => {
        let id = block.id;
        while (occupiedIds.has(id)) id += '-1';
        occupiedIds.add(id);
        return { ...block, id, campusId: block.campusId ?? activeCampusId, updatedAt: nowIso };
      }),
    };
    if (result.placedBlocks.length) {
      const nextDateBlocks = [...sameDateBlocks, ...result.placedBlocks]
        .sort((a, b) => a.startMin - b.startMin || a.id.localeCompare(b.id));
      await persistScheduledBlocksForDate(normalizedDate, nextDateBlocks);
      const next = [...blocks.filter((block) => block.date !== normalizedDate), ...nextDateBlocks]
        .sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin || a.id.localeCompare(b.id));
      scheduledBlocksRef.current = next;
      setScheduledBlocks(next);
    }
    return result;
  }), [enqueueV2Mutation, normalizedV2Date]);

  const removeScheduledBlockV2 = useCallback((id: string) => enqueueV2Mutation(async () => {
    const block = scheduledBlocksRef.current.find((item) => item.id === id);
    if (!block) return;
    await deleteScheduledBlock(id);
    const next = removeScheduledBlock(scheduledBlocksRef.current, id);
    scheduledBlocksRef.current = next;
    setScheduledBlocks(next);
  }), [enqueueV2Mutation]);

  const replaceScheduledBlocksForDateV2 = useCallback((date: string, blocks: ScheduledBlock[]) => enqueueV2Mutation(async () => {
    const normalizedDate = normalizedV2Date(date);
    const reconciled = reconcileDateBlocks(normalizedDate,
      [...scheduledBlocksRef.current.filter((block) => block.date !== normalizedDate), ...blocks]);
    await commitBlocksForDate(normalizedDate, reconciled);
  }), [enqueueV2Mutation, normalizedV2Date, reconcileDateBlocks, commitBlocksForDate]);

  const syncDateBlocksV2 = useCallback((date: string, blocks: ScheduledBlock[], expectedCampusId?: string, acceptVersion?: () => boolean, recordVersion?: () => void) => enqueueV2Mutation(async () => {
    const normalizedDate = normalizedV2Date(date);
    const activeCampusId = activeCampusV2IdRef.current;
    if (expectedCampusId && expectedCampusId !== activeCampusId) throw new Error('校区已切换，请重新生成预览。');
    const dateBlocks = scheduledBlocksRef.current.filter((block) => block.date === normalizedDate);
    if (acceptVersion && !acceptVersion()) return dateBlocks;
    const eventCampus = new Map(eventsV2Ref.current.map((event) => [event.id,event.campusId]));
    const otherCampusBlocks = dateBlocks.filter((block) => {
      const campusId = block.campusId || eventCampus.get(block.eventId);
      return campusId && campusId !== activeCampusId;
    });
    const occupiedIds = new Set(otherCampusBlocks.map((block) => block.id));
    const belongsToCampus = (eventId: string) => eventCampus.has(eventId)
      && (!eventCampus.get(eventId) || eventCampus.get(eventId) === activeCampusId);
    const submitted = new Set(blocks.map((block) => block.id));
    const retained = acceptVersion ? dateBlocks.filter((block) => block.status === 'bumped'
      && !submitted.has(block.id) && !occupiedIds.has(block.id) && belongsToCampus(block.eventId)) : [];
    const sanitized = blocks.filter((block) => block.date === normalizedDate && !occupiedIds.has(block.id)
      && (!block.campusId || block.campusId === activeCampusId) && belongsToCampus(block.eventId))
      .map((block) => ({
        ...block,
        campusId: block.campusId ?? activeCampusId,
        source: block.source ?? ('manual' as const),
        updatedAt: block.updatedAt || new Date().toISOString(),
      }));
    const merged = [...otherCampusBlocks, ...retained, ...sanitized]
      .sort((a, b) => a.startMin - b.startMin || a.id.localeCompare(b.id));
    await commitBlocksForDate(normalizedDate, merged);
    recordVersion?.();
    return merged;
  }), [enqueueV2Mutation, normalizedV2Date, commitBlocksForDate]);

  const commitAutoScheduleV2 = useCallback((
    date: string,
    autoBlocks: ScheduledBlock[],
    label = 'AI 自动排程',
    expectedCampusId?: string,
  ) => enqueueV2Mutation(async () => {
    const normalizedDate = normalizedV2Date(date);
    const activeCampusId = activeCampusV2IdRef.current;
    if (expectedCampusId && expectedCampusId !== activeCampusId) throw new Error('校区已切换，请重新生成预览。');
    const eventsById = new Map(eventsV2Ref.current.map((event) => [event.id, event]));
    const allDateBlocks = scheduledBlocksRef.current.filter((block) => block.date === normalizedDate);
    const otherCampusBlocks = allDateBlocks.filter((block) => block.campusId && block.campusId !== activeCampusId);
    const beforeBlocks = allDateBlocks.filter((block) => !block.campusId || block.campusId === activeCampusId);
    const preservedManual = beforeBlocks.filter((block) => block.source !== 'auto' && block.status !== 'bumped');
    const nowIso = new Date().toISOString();
    const opId = `op-${Crypto.randomUUID()}`;
    const taggedAuto: ScheduledBlock[] = [];
    for (const block of autoBlocks) {
      if (block.date !== normalizedDate) continue;
      const event = eventsById.get(block.eventId);
      if (!event || event.completed || isRecurringEventCompletedOn(event, normalizedDate)) {
        throw new Error('待排事件已变更，请重新生成排程预览。');
      }
      const overlapsManual = preservedManual.some(
        (existing) => existing.startMin < block.endMin && block.startMin < existing.endMin,
      );
      if (overlapsManual) continue;
      taggedAuto.push({
        ...block,
        id: `${opId}-${block.id}`,
        campusId: block.campusId ?? activeCampusId,
        source: 'auto',
        status: 'placed',
        updatedAt: nowIso,
      });
    }
    const afterCampusBlocks = [...preservedManual, ...taggedAuto]
      .sort((a, b) => a.startMin - b.startMin || a.id.localeCompare(b.id));
    const mergedDateBlocks = [...otherCampusBlocks, ...afterCampusBlocks]
      .sort((a, b) => a.startMin - b.startMin || a.id.localeCompare(b.id));
    const undoEntry: ScheduleUndoEntry = {
      opId,
      date: normalizedDate,
      source: 'auto',
      label,
      beforeBlocks,
      afterBlocks: afterCampusBlocks,
      createdAt: nowIso,
      undone: false,
    };
    const nextUndoLog = [undoEntry, ...scheduleUndoLogRef.current].slice(0, 20);
    await commitBlocksForDate(normalizedDate, mergedDateBlocks);
    await saveScheduleUndoLog(nextUndoLog);
    scheduleUndoLogRef.current = nextUndoLog;
    setScheduleUndoLog(nextUndoLog);
    return { blocks: mergedDateBlocks, undoEntry };
  }), [enqueueV2Mutation, normalizedV2Date, commitBlocksForDate]);

  const refreshScheduleDataV2 = useCallback(() => enqueueV2Mutation(async () => {
    const [events, blocks, undoLog] = await Promise.all([
      listEvents(), listScheduledBlocks(), loadScheduleUndoLog(),
    ]);
    eventsV2Ref.current = events;
    setEventsV2(events);
    scheduledBlocksRef.current = blocks;
    setScheduledBlocks(blocks);
    scheduleUndoLogRef.current = undoLog;
    setScheduleUndoLog(undoLog);
  }), [enqueueV2Mutation]);

  const undoScheduleOpV2 = useCallback((opId?: string) => enqueueV2Mutation(async () => {
    const [log, currentBlocks, events] = await Promise.all([
      loadScheduleUndoLog(), listScheduledBlocks(), listEvents(),
    ]);
    scheduleUndoLogRef.current = log;
    setScheduleUndoLog(log);
    scheduledBlocksRef.current = currentBlocks;
    setScheduledBlocks(currentBlocks);
    eventsV2Ref.current = events;
    setEventsV2(events);
    const target = opId
      ? log.find((entry) => entry.opId === opId && !entry.undone)
      : log.find((entry) => !entry.undone);
    if (!target) throw new Error('没有可撤回的 AI 排程记录。');
    const result = await undoPlannedScheduleBatch(target.opId);
    scheduleUndoLogRef.current = result.scheduleUndoLog;
    setScheduleUndoLog(result.scheduleUndoLog);
    scheduledBlocksRef.current = result.allBlocks;
    setScheduledBlocks(result.allBlocks);
    eventsV2Ref.current = result.events;
    setEventsV2(result.events);
    return { undoneOpId: result.undoneOpId, date: result.date, blocks: result.blocks };
  }), [enqueueV2Mutation]);

  const bumpBlocksForEmergencyV2 = useCallback((date: string, startMin: number, endMin: number) => enqueueV2Mutation(async () => {
    const normalizedDate = normalizedV2Date(date);
    if (!Number.isInteger(startMin) || !Number.isInteger(endMin) || startMin < 0 || endMin > 1440 || startMin >= endMin) {
      throw new Error('突发时段无效。');
    }
    const nowIso = new Date().toISOString();
    const result = insertEmergencyAndBumpBlocks(normalizedDate, startMin, endMin, scheduledBlocksRef.current, activeCampusV2IdRef.current);
    await commitBlocksForDate(normalizedDate, result.blocks
      .filter((block) => block.date === normalizedDate)
      .map((block) => result.bumpedIds.includes(block.id) ? { ...block, updatedAt: nowIso } : block));
    return result.bumpedIds;
  }), [enqueueV2Mutation, normalizedV2Date, commitBlocksForDate]);

  const writeDayOverrides = useCallback((update: (current: DayOverride[]) => DayOverride[], date: string) => enqueueV2Mutation(async () => {
    const normalizedDate = normalizedV2Date(date);
    const nextOverrides = update(dayOverridesRef.current);
    const reconciled = reconcileDateBlocks(normalizedDate, scheduledBlocksRef.current, nextOverrides);
    const db = await getDatabase();
    await db.withExclusiveTransactionAsync(async (transaction) => {
      await saveDayOverrides(nextOverrides, transaction);
      await persistScheduledBlocksForDate(normalizedDate, reconciled, transaction);
    });
    dayOverridesRef.current = nextOverrides;
    setDayOverrides(nextOverrides);
    const nextBlocks = [...scheduledBlocksRef.current.filter((block) => block.date !== normalizedDate), ...reconciled]
      .sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin || a.id.localeCompare(b.id));
    scheduledBlocksRef.current = nextBlocks;
    setScheduledBlocks(nextBlocks);
  }), [enqueueV2Mutation, normalizedV2Date, reconcileDateBlocks]);

  const setDayOverrideV2 = useCallback((override: DayOverride) => writeDayOverrides((current) => [
    ...current.filter((item) => !(item.date === override.date && item.courseKey === override.courseKey && item.campusId === override.campusId)), override,
  ], override.date), [writeDayOverrides]);

  const clearDayOverrideV2 = useCallback((date: string, courseKey: string, campusId?: string) => writeDayOverrides(
    (current) => current.filter((item) => !(item.date === date && item.courseKey === courseKey && (!item.campusId || item.campusId === campusId))), date,
  ), [writeDayOverrides]);

  const setPlanEntryMode = useCallback((mode: PlanEntryMode) => enqueueV2Mutation(async () => {
    if (mode !== 'events' && mode !== 'route') throw new Error('规划入口模式无效。');
    await saveClientState('sg_v2_plan_entry_mode', mode);
    planEntryModeRef.current = mode;
    setPlanEntryModeState(mode);
  }), [enqueueV2Mutation]);

  const persistExecution = useCallback(async (next: ActiveTripExecution | null) => {
    await saveActiveTripExecution(next);
    tripExecRef.current = next;
    setActiveTripExec(next);
  }, []);

  const refreshEpisodicSamples = useCallback(async () => {
    const refreshed = await listEpisodicSamples();
    episodicSamplesRef.current = refreshed;
    setEpisodicSamples(refreshed);
    setEpisodicSampleCount(refreshed.length);
    return refreshed;
  }, []);

  const recordTripSample = useCallback(async (sample: Omit<EpisodicSample, 'isOutlier'> & { isOutlier?: boolean }) => {
    await recordEpisodicSample({
      ...sample,
      schemaVersion: sample.schemaVersion ?? 2,
      expectedP50Min: sample.expectedP50Min ?? sample.expectedMin,
      expectedP80Min: sample.expectedP80Min ?? sample.expectedMin * 1.25,
      modelVersion: sample.modelVersion ?? 'baseline-shadow-v1',
    });
    await refreshEpisodicSamples();
  }, [refreshEpisodicSamples]);

  const listEpisodicSamplesV2 = useCallback((filters?: { campusId?: string }) =>
    enqueueV2Mutation(() => listEpisodicSamples(filters)), [enqueueV2Mutation]);

  const deleteEpisodicSampleV2 = useCallback((id: string) => enqueueV2Mutation(async () => {
    const deleted = await deleteEpisodicSample(id);
    const samples = await refreshEpisodicSamples();
    return { deleted, sampleSummary: summarizeEpisodicSamples(samples, activeCampusV2IdRef.current) };
  }), [enqueueV2Mutation, refreshEpisodicSamples]);

  const clearEpisodicSamplesV2 = useCallback((options?: ClearEpisodicSampleOptions) => enqueueV2Mutation(async () => {
    const deletedCount = await clearEpisodicSamples(options);
    const samples = await refreshEpisodicSamples();
    return { deletedCount, sampleSummary: summarizeEpisodicSamples(samples, activeCampusV2IdRef.current) };
  }), [enqueueV2Mutation, refreshEpisodicSamples]);

  const recordEpisodicSampleV2 = useCallback(
    (sample: Omit<EpisodicSample, 'isOutlier'> & { isOutlier?: boolean }) => enqueueV2Mutation(async () => {
      await recordTripSample(sample);
    }),
    [enqueueV2Mutation, recordTripSample],
  );

  const buildConfirmedExecutionSync = useCallback((trip: ConfirmedTrip, receipts: Readonly<Record<string, EventCredential>> = {}) => {
    const campus = campusesV2Ref.current.find(({ id }) => id === activeCampusV2IdRef.current) ?? campusesV2Ref.current[0];
    const mobility = mobilityProfilesRef.current.find(({ id }) => id === activeMobilityIdRef.current) ?? mobilityProfilesRef.current[0] ?? DEFAULT_MOBILITY_PROFILES[0];
    const execution = buildActiveTripExecutionFromConfirmed(campus, mobility, trip.snapshot, trip.plan, receipts);
    return { ...execution, tripId: trip.id };
  }, []);

  const buildConfirmedExecution = useCallback(async (trip: ConfirmedTrip) => {
    const campus = campusesV2Ref.current.find(({ id }) => id === activeCampusV2IdRef.current) ?? campusesV2Ref.current[0];
    const mobility = mobilityProfilesRef.current.find(({ id }) => id === activeMobilityIdRef.current) ?? mobilityProfilesRef.current[0] ?? DEFAULT_MOBILITY_PROFILES[0];
    const receipts: Record<string, EventCredential> = {};
    const notices = await listInboxNotices().catch(() => []);
    const sourceTasks = trip.allTasks.length ? trip.allTasks : trip.snapshot.tasks;
    for (const task of sourceTasks) {
      const parcelId = task.id.startsWith('parcel-') ? task.id.slice('parcel-'.length) : null;
      const exactNotice = parcelId ? notices.find((item) => !item.completed && item.notice_id === parcelId) : null;
      const node = campus.nodes.find((item) => item.id === task.place || item.name === task.place
        || item.code === task.place || item.aliases.includes(task.place));
      const placeNames = new Set([task.place, node?.id, node?.code, node?.name, ...(node?.aliases ?? [])]
        .filter((name): name is string => Boolean(name)));
      const notice = exactNotice ?? notices.find((item) => !item.completed && (item.place !== null && placeNames.has(item.place)));
      if (notice) receipts[task.id] = {
        kind: 'pickup', code: notice.code, note: notice.notice_text,
      };
    }
    const completeIds = new Set(trip.completedTaskIds);
    if (completeIds.size === 0) return buildConfirmedExecutionSync(trip, receipts);
    const fullSnapshot = { ...trip.snapshot, tasks: sourceTasks };
    const fullPlan = plan(fullSnapshot);
    if (fullPlan.status !== 'ok' || audit(fullSnapshot, fullPlan).length > 0) {
      return buildConfirmedExecutionSync(trip, receipts);
    }
    const execution = buildActiveTripExecutionFromConfirmed(
      campus,
      mobility,
      fullSnapshot,
      fullPlan,
      receipts,
    );
    const stops = execution.stops.map((stop) => completeIds.has(stop.stopId)
      ? { ...stop, status: 'cleared' as const }
      : stop);
    const firstPending = stops.findIndex((stop) => stop.status === 'pending');
    const nowIso = new Date().toISOString();
    return {
      ...execution,
      tripId: trip.id,
      stops,
      currentStopIndex: firstPending < 0 ? stops.length : firstPending,
      phase: firstPending < 0 ? 'finish' as const : 'travel' as const,
      legStartedAtIso: nowIso,
      updatedAt: nowIso,
    };
  }, [buildConfirmedExecutionSync]);
  const commitPrefsV2 = useCallback((next: AppPrefsV2) => {
    setLanSyncAllowed(next.allowLanSync === true);
    prefsV2Ref.current = next;
    setPrefsV2(next);
    setThemeModeState(next.theme);
    activeCampusV2IdRef.current = next.activeCampusId;
    setActiveCampusV2Id(next.activeCampusId);
    activeMobilityIdRef.current = next.activeMobilityId;
    setActiveMobilityId(next.activeMobilityId);
  }, []);

  const refreshLocalState = useCallback(async () => {
    const [entities, savedTripReview] = await Promise.all([
      loadAppEntities(),
      loadPendingTripReview(),
    ]);
    const profile = entities.find((item) => item.entity_type === 'profile'
      && item.entity_id === 'personal' && !item.deleted);
    const schedule = entities.find((item) => item.entity_type === 'schedule'
      && !item.deleted);
    scheduleIdRef.current = schedule?.entity_id ?? null;
    scheduleSnapshotRef.current = schedule?.snapshot ?? null;
    const personalTasks = entities.filter((item) => item.entity_type === 'study_task' && !item.deleted)
      .map((item) => taskFromEntity(item)).filter((task): task is CampusTask => task !== null);
    const trips = entities.filter((item) => item.entity_type === 'trip' && !item.deleted)
      .map((item) => tripFromEntity(item)).filter((trip): trip is ConfirmedTrip => trip !== null);
    if (profile || schedule || personalTasks.length) {
      setDraft((current) => ({
        ...current,
        ...(profile && typeof profile.snapshot?.buffer === 'number'
          ? { buffer: profile.snapshot.buffer }
          : {}),
        ...(schedule ? draftFromSchedule(schedule.snapshot, current) : {}),
        ...(personalTasks.length ? { tasks: mergeStudyTasks(current.tasks, personalTasks) } : {}),
      }));
    }
    const activeTrip = trips.find((trip) => !trip.closed);
    pendingReviewRef.current = hasPendingTripRouteReview(savedTripReview);
    setConfirmedTrip(pendingReviewRef.current ? null : activeTrip ?? null);
    await enqueueV2Mutation(async () => {
      const current = tripExecRef.current;
      if (pendingReviewRef.current) {
        if (current?.tripId === savedTripReview?.entity_id) await persistExecution(null);
      } else if (activeTrip && !current) {
        await persistExecution(await buildConfirmedExecution(activeTrip));
      } else if (activeTrip && current?.tripId !== activeTrip.id
        && entities.some((entity) => entity.entity_type === 'trip' && entity.entity_id === current?.tripId)) {
        await persistExecution(await buildConfirmedExecution(activeTrip));
      } else if (current && entities.some((entity) => entity.entity_type === 'trip'
        && entity.entity_id === current.tripId && (entity.deleted || entity.snapshot?.closed === true))) {
        await persistExecution(null);
      }
    });
    if (savedTripReview?.snapshot) {
      try {
        const currentMinute = parseClock(currentClock()) ?? 0;
        const replanned = replanPersistedTrip(savedTripReview.snapshot, currentMinute);
        setPendingTripReview({
          entityId: savedTripReview.entity_id,
          snapshot: replanned.snapshot,
          review: replanned.review,
          error: null,
        });
      } catch (error) {
        setPendingTripReview({
          entityId: savedTripReview.entity_id,
          snapshot: savedTripReview.snapshot,
          review: null,
          error: error instanceof Error ? error.message : '无法重新规划这段行程。',
        });
      }
    } else {
      setPendingTripReview(null);
    }
  }, [buildConfirmedExecution, enqueueV2Mutation, persistExecution]);

  const refreshV2BusinessState = useCallback(async () => {
    const campusId = activeCampusV2IdRef.current;
    const [campuses, days, rules, events, blocks, memories, proposals, courses] = await Promise.all([
      loadCampusesV2(), loadDayOverrides(), loadRestRules(), listEvents(), listScheduledBlocks(),
      loadL3Memories(), loadEvolutionProposals(), loadDraft<ScheduleCourse[]>(courseCatalogDraftKey(campusId)),
    ]);
    const nextCampuses = campuses.length ? campuses : DEFAULT_CAMPUS_PROFILES_V2;
    const activeCampus = nextCampuses.find((item) => item.id === campusId) ?? nextCampuses[0];
    campusesV2Ref.current = nextCampuses; setCampusesV2(nextCampuses);
    activeCampusV2IdRef.current = activeCampus.id; setActiveCampusV2Id(activeCampus.id);
    if (prefsV2Ref.current.activeCampusId !== activeCampus.id) commitPrefsV2({ ...prefsV2Ref.current, activeCampusId: activeCampus.id });
    const legacyCampus = oldCampusForV2(activeCampus);
    const nextLegacy = [...legacyCampusesRef.current.filter((item) => item.id !== legacyCampus.id), legacyCampus];
    legacyCampusesRef.current = nextLegacy; setCustomCampuses(nextLegacy); setActiveCampusId(legacyCampus.id);
    dayOverridesRef.current = days; setDayOverrides(days);
    restRulesRef.current = rules; setRestRules(rules);
    eventsV2Ref.current = events; setEventsV2(events);
    eventsInitializedRef.current = events.length > 0 || eventsInitializedRef.current;
    setEventsInitialized(eventsInitializedRef.current);
    scheduledBlocksRef.current = blocks; setScheduledBlocks(blocks);
    l3MemoriesRef.current = memories; setL3Memories(memories);
    evolutionProposalsRef.current = proposals; setEvolutionProposals(proposals);
    courseCatalogRef.current = courses ?? []; setCourseCatalog(courses ?? []);
  }, [commitPrefsV2]);

  const refreshConflicts = useCallback(async () => {
    const [{ listConflicts }, { createSyncV2StorageBridge }] = await Promise.all([
      import('@/src/data/repository'), import('@/src/data/v2-store'),
    ]);
    const [legacy, v2] = await Promise.all([listConflicts(), createSyncV2StorageBridge().then((store) => store.listConflicts())]);
    const count = legacy.length + v2.length;
    setConflictCount(count);
    return count;
  }, []);

  const listConflictsV2 = useCallback(async (): Promise<SyncV2Conflict[]> => {
    const credentials = credentialsRef.current;
    if (!credentials) return [];
    const [{ createSyncV2StorageBridge }, api] = await Promise.all([
      import('@/src/data/v2-store'), Promise.resolve(createSyncV2Api(credentials)),
    ]);
    const result = await api.listConflictsV2();
    const items = Array.isArray(result.items) ? result.items as SyncV2Conflict[] : [];
    const store = await createSyncV2StorageBridge();
    await store.saveServerConflicts(items as unknown as Array<Record<string, unknown>>);
    return items;
  }, []);

  const syncNow = useCallback(async () => {
    const activeCredentials = credentialsRef.current;
    if (!activeCredentials) { setSyncStatus('unpaired'); return; }
    if (syncInProgress.current) return syncInProgress.current;
    const operation = (async () => {
      setSyncStatus('syncing'); setSyncError(null);
      try {
        await synchronizeStoredV2(createSyncV2Api(activeCredentials), activeCredentials);
        await synchronize((await import('@/src/data/repository')).syncRepository,
          new PinnedSyncClient(activeCredentials), activeCredentials);
        await refreshV2BusinessState();
        await refreshLocalState();
        const remainingConflicts = await refreshConflicts();
        setSyncStatus(remainingConflicts > 0 ? 'conflict' : 'synced');
      } catch (error) {
        const message = error instanceof Error ? error.message : '同步暂时不可用。';
        setSyncError(message); setSyncStatus('offline');
        throw error instanceof Error ? error : new Error(message);
      }
    })();
    syncInProgress.current = operation;
    try { await operation; } finally { syncInProgress.current = null; }
  }, [conflictCount, refreshConflicts, refreshLocalState, refreshV2BusinessState]);

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const [storedPrefs, loadedPrefs, loadedCampuses, loadedCampusTombstones, loadedMobility,
          loadedMobilityTombstones, loadedUndoLog, loadedEventsInit, loadedRest,
          loadedDays, loadedMemories, loadedProposals, loadedPhrases, savedEvents,
          savedBlocks, samples, savedCampusId, savedPreset, savedMobility, savedTheme,
          savedLegacyCampuses, savedExecution, savedOrigins, savedPlanMode] = await Promise.all([
          loadClientState<AppPrefsV2>(SG_V2_STORAGE_KEYS.APP_PREFS),
          loadAppPrefsV2(), loadCampusesV2(), loadCampusTombstones(), loadMobilityProfiles(),
          loadMobilityTombstones(), loadScheduleUndoLog(), loadEventsInitialized(), loadRestRules(),
          loadDayOverrides(), loadL3Memories(), loadEvolutionProposals(), listCustomPhrases(),
          listEvents(), listScheduledBlocks(), listEpisodicSamples(),
          loadClientState<CampusId>('active_campus_id'),
          loadClientState<CampusPresetId>('active_preset'),
          loadClientState<MobilityMode>('mobility_mode'),
          loadClientState<ThemeMode>('theme_mode'),
          loadClientState<CustomCampus[]>('custom_campuses'),
          loadActiveTripExecution(),
          loadClientState<Record<string, string>>('sg_v2_standby_origins'),
          loadClientState<PlanEntryMode>('sg_v2_plan_entry_mode'),
        ]);
        if (!mounted) return;
        const initialRestRules = normalizeRestRulesLunchV2(loadedRest);
        if (initialRestRules.lunchEnd !== loadedRest.lunchEnd || initialRestRules.lunchStart !== loadedRest.lunchStart) {
          await saveRestRules(initialRestRules).catch(() => undefined);
        }
        const initialPlanMode: PlanEntryMode = savedPlanMode === 'route' ? 'route' : 'events';
        const effectiveEventsInit = Boolean(loadedEventsInit || savedEvents.length > 0);
        eventsInitializedRef.current = effectiveEventsInit;
        setEventsInitialized(effectiveEventsInit);
        eventsV2Ref.current = savedEvents;
        setEventsV2(savedEvents);
        scheduledBlocksRef.current = savedBlocks;
        setScheduledBlocks(savedBlocks);
        scheduleUndoLogRef.current = loadedUndoLog;
        setScheduleUndoLog(loadedUndoLog);
        campusTombstonesRef.current = loadedCampusTombstones;
        setCampusTombstones(loadedCampusTombstones);
        mobilityTombstonesRef.current = loadedMobilityTombstones;
        setMobilityTombstones(loadedMobilityTombstones);
        dayOverridesRef.current = loadedDays;
        setDayOverrides(loadedDays);
        planEntryModeRef.current = initialPlanMode;
        setPlanEntryModeState(initialPlanMode);
        const campuses = loadedCampuses.length ? loadedCampuses : DEFAULT_CAMPUS_PROFILES_V2;
        tripExecRef.current = savedExecution;
        setActiveTripExec(savedExecution);
        standbyOriginsRef.current = savedOrigins ?? {};
        setStandbyOrigins(standbyOriginsRef.current);
        const validStoredCampusId = storedPrefs?.activeCampusId
          && campuses.some((campus) => campus.id === storedPrefs.activeCampusId)
          ? storedPrefs.activeCampusId : null;
        const migratedCampusId = savedCampusId ? v2CampusIdForLegacy(savedCampusId) : null;
        const campusId = validStoredCampusId
          ?? (migratedCampusId && campuses.some((campus) => campus.id === migratedCampusId)
            ? migratedCampusId : campuses[0].id);
        const profiles = loadedMobility.length ? loadedMobility : [...DEFAULT_MOBILITY_PROFILES];
        const resolvedMobilityId = profiles.some((profile) => profile.id === storedPrefs?.activeMobilityId)
          ? storedPrefs!.activeMobilityId
          : profiles.some((profile) => profile.id === savedMobility)
            ? savedMobility!
            : profiles[0].id;
        const prefs: AppPrefsV2 = {
          ...loadedPrefs,
          ...(storedPrefs ?? {}),
          allowLanSync: loadedPrefs.allowLanSync === true,
          theme: storedPrefs?.theme === 'day' || storedPrefs?.theme === 'night'
            ? storedPrefs.theme : savedTheme ?? loadedPrefs.theme,
          activeCampusId: campusId,
          activeMobilityId: resolvedMobilityId,
          autoClassView: (storedPrefs?.autoClassView ?? loadedPrefs.autoClassView) !== false,
          liveReminderEnabled: (storedPrefs?.liveReminderEnabled ?? loadedPrefs.liveReminderEnabled) !== false,
          floatingCapsuleEnabled: Boolean(storedPrefs?.floatingCapsuleEnabled ?? loadedPrefs.floatingCapsuleEnabled),
        };
        const selectedCampus = campuses.find((campus) => campus.id === campusId) ?? campuses[0];
        const activeMobility = profiles.find((profile) => profile.id === prefs.activeMobilityId)
          ?? profiles[0];
        const oldCampus = oldCampusForV2(selectedCampus);
        const mergedLegacyCampuses = [
          ...(savedLegacyCampuses ?? []).filter((campus) => campus.id !== oldCampus.id),
          oldCampus,
        ];
        const storedCatalog = await loadDraft<ScheduleCourse[]>(`course-catalog-${oldCampus.id}`);
        const migratedCatalog = storedCatalog
          ?? (savedCampusId ? await loadDraft<ScheduleCourse[]>(`course-catalog-${savedCampusId}`) : null)
          ?? (savedPreset ? getCampusPreset(savedPreset).schedule as ScheduleCourse[] : []);
        if (!storedCatalog) await saveDraft(`course-catalog-${oldCampus.id}`, migratedCatalog);
        setLanSyncAllowed(prefs.allowLanSync === true);
        setPrefsV2(prefs);
        prefsV2Ref.current = prefs;
        setCampusesV2(campuses);
        campusesV2Ref.current = campuses;
        setActiveCampusV2Id(selectedCampus.id);
        activeCampusV2IdRef.current = selectedCampus.id;
        setMobilityProfiles(profiles);
        mobilityProfilesRef.current = profiles;
        setActiveMobilityId(activeMobility.id);
        activeMobilityIdRef.current = activeMobility.id;
        setRestRules(initialRestRules);
        restRulesRef.current = initialRestRules;
        setL3Memories(loadedMemories);
        l3MemoriesRef.current = loadedMemories;
        setEvolutionProposals(loadedProposals);
        evolutionProposalsRef.current = loadedProposals;
        setCustomPhrases(loadedPhrases);
        customPhrasesRef.current = loadedPhrases;
        setCourseCatalog(migratedCatalog);
        courseCatalogRef.current = migratedCatalog;
        episodicSamplesRef.current = samples;
        setEpisodicSamples(samples);
        setEpisodicSampleCount(samples.length);
        setCustomCampuses(mergedLegacyCampuses);
        setActiveCampusId(oldCampus.id);
        setActivePresetState('default_demo');
        setThemeModeState(prefs.theme);
        setMobilityState(activeMobility.id === 'bike' ? 'bike' : activeMobility.id === 'snow' ? 'snow' : 'walk');
        setDraft((current) => ({ ...current, start: oldCampus.defaultStart, goal: oldCampus.defaultGoal }));
        setV2Ready(true);
      } catch (error) {
        if (mounted) {
          const campus = DEFAULT_CAMPUS_PROFILES_V2[0];
          const oldCampus = oldCampusForV2(campus);
          setCustomCampuses((current) => [...current.filter((item) => item.id !== oldCampus.id), oldCampus]);
          setActiveCampusId(oldCampus.id);
          setActivePresetState('default_demo');
          setDraft((current) => ({ ...current, start: oldCampus.defaultStart, goal: oldCampus.defaultGoal }));
          setV2Error(error instanceof Error ? error.message : 'V2 本地资料读取失败，已使用默认资料。');
          setV2Ready(true);
        }
      } finally {
        resolveV2LoadRef.current();
      }
    })();
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const [savedDraft, savedCampuses, savedCredentials, deviceId] = await Promise.all([
          import('@/src/data/repository').then(({ loadDraft }) => loadDraft<ArrangementDraft>('arrangement')),
          loadClientState<CustomCampus[]>('custom_campuses'),
          loadCredentials(),
          getLocalDeviceId(),
        ]);
        if (!mounted) return;
        const selectedV2Campus = campusesV2Ref.current.find((campus) => campus.id === activeCampusV2IdRef.current)
          ?? campusesV2Ref.current[0];
        const selectedLegacyCampus = oldCampusForV2(selectedV2Campus);
        if (savedCampuses) setCustomCampuses([
          ...savedCampuses.filter((campus) => campus.id !== selectedLegacyCampus.id), selectedLegacyCampus,
        ]);
        if (savedDraft) setDraft({ ...initialDraft(), ...savedDraft });
        setActivePresetState('default_demo');
        setActiveCampusId(selectedLegacyCampus.id);
        setDraft((current) => ({ ...current, start: selectedLegacyCampus.defaultStart, goal: selectedLegacyCampus.defaultGoal }));
        const selectedMobility = mobilityProfilesRef.current.find((profile) => profile.id === activeMobilityIdRef.current);
        setMobilityState(selectedMobility?.id === 'bike' ? 'bike' : selectedMobility?.id === 'snow' ? 'snow' : 'walk');
        setThemeModeState(prefsV2Ref.current.theme);
        deviceIdRef.current = savedCredentials?.deviceId ?? deviceId;
        credentialsRef.current = savedCredentials;
        await refreshLocalState();
        await refreshConflicts();
        setReady(true);
        if (!savedCredentials) setSyncStatus('unpaired');
      } catch (error) {
        if (mounted) {
          setSyncStatus('offline');
          setSyncError(error instanceof Error ? error.message : '本地数据打开失败。');
          setReady(true);
        }
      }
    })();
    return () => { mounted = false; };
  }, [refreshConflicts, refreshLocalState]);

  useEffect(() => {
    if (ready) void saveDraft('arrangement', draft).catch(() => undefined);
  }, [draft, ready]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopTimer = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    const reportForeground = (state: string | null) => {
      const inForeground = state === 'active';
      setIsAppActive(inForeground);
      void setAppForegroundAsync(inForeground).catch(() => undefined);
      stopTimer();
      if (inForeground) {
        setLiveNow(Date.now());
        timer = setInterval(() => setLiveNow(Date.now()), 60_000);
      }
    };
    reportForeground(NativeAppState.currentState ?? null);
    const subscription = NativeAppState.addEventListener('change', (state) => {
      reportForeground(state);
      if (state === 'active' && credentialsRef.current) void syncNow().catch(() => undefined);
    });
    return () => {
      stopTimer();
      subscription.remove();
    };
  }, [syncNow]);

  useEffect(() => {
    if (!ready || initialSyncDoneRef.current) return;
    initialSyncDoneRef.current = true;
    if (credentialsRef.current && isAppActive) {
      void syncNow().catch(() => undefined);
    }
  }, [isAppActive, ready, syncNow]);

  useEffect(() => {
    const activeCredentials = credentialsRef.current;
    if (!ready || !isAppActive || !activeCredentials) return;
    if (syncStatus !== 'synced' && syncStatus !== 'conflict') return;

    let cancelled = false;
    const controller = new AbortController();

    void (async () => {
      try {
        const { createSyncV2StorageBridge } = await import('@/src/data/v2-store');
        const store = await createSyncV2StorageBridge();
        while (!cancelled && !controller.signal.aborted && credentialsRef.current === activeCredentials) {
          const cursor = await store.getCursor();
          const result = await waitSyncV2(activeCredentials, cursor, 25, { signal: controller.signal });
          if (cancelled || controller.signal.aborted || credentialsRef.current !== activeCredentials) break;
          if (result?.changed) {
            await syncNow();
          }
        }
      } catch (error) {
        if (cancelled || controller.signal.aborted) return;
        if (error instanceof Error && error.name === 'AbortError') return;
        const message = error instanceof Error ? error.message : '同步连接已断开。';
        setSyncError(message);
        setSyncStatus('offline');
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isAppActive, ready, syncNow, syncStatus]);

  const pair = useCallback(async (qrText: string, deviceName = 'Android 手机', signal?: AbortSignal) => {
    const payload = parsePairingPayload(qrText, prefsV2Ref.current.allowLanSync === true);
    setSyncStatus('syncing');
    setSyncError(null);
    try {
      const request = createPairingRequest(payload);
      const paired = await completePairing(payload, deviceName, request, undefined, signal);
      await saveCredentials(paired);
      await setSyncCredentialState(paired.deviceId);
      credentialsRef.current = paired;
      deviceIdRef.current = paired.deviceId;
      await syncNow();
    } catch (error) {
      setSyncStatus(credentialsRef.current ? 'offline' : 'unpaired');
      setSyncError(error instanceof Error ? error.message : '配对未完成。');
      throw error;
    }
  }, [syncNow]);

  const unpair = useCallback(async () => {
    await removeCredentials();
    credentialsRef.current = null;
    setSyncStatus('unpaired');
    setSyncError(null);
  }, []);

  const resolveConflictV2 = useCallback(async (conflictId: string, body: {
    expectedRevision: number; choice: 'keep_current' | 'apply_incoming' | 'use_merged'; mergedPayload?: unknown;
  }) => {
    const credentials = credentialsRef.current;
    if (!credentials) throw new Error('请先连接电脑，再处理 V2 同步冲突。');
    const { createSyncV2StorageBridge } = await import('@/src/data/v2-store');
    const { resolveSyncV2Conflict } = await import('@/src/data/sync-v2-engine');
    const store = await createSyncV2StorageBridge();
    const result = await resolveSyncV2Conflict(store, createSyncV2Api(credentials), conflictId, body);
    if (result.status === 'conflict') {
      await refreshConflicts();
      throw new Error('冲突内容已更新，请刷新后重新选择处理方式。');
    }
    await synchronizeStoredV2(createSyncV2Api(credentials), credentials);
    await refreshV2BusinessState();
    await refreshConflicts();
    return result;
  }, [refreshConflicts, refreshV2BusinessState]);

  const resolveConflict = useCallback(async (
    conflictId: string,
    choice: 'local' | 'desktop',
  ) => {
    const { listConflicts } = await import('@/src/data/repository');
    const conflict = (await listConflicts()).find((item) => item.conflict_id === conflictId);
    if (!conflict) return;
    if (conflict.server_conflict_id && credentialsRef.current) {
      const result = await new PinnedSyncClient(credentialsRef.current).request<{
        entity_type: string;
        entity_id: string;
        revision: number;
        snapshot: Record<string, unknown> | null;
        deleted: boolean;
      }>(`/sync/conflicts/${encodeURIComponent(conflict.server_conflict_id)}/resolve`, {
        method: 'POST',
        body: { choice: choice === 'local' ? 'keep_incoming' : 'keep_current' },
      });
      await applyServerResolution(conflictId, result);
    } else {
      await resolveLocalConflict(
        conflictId,
        deviceIdRef.current || await getLocalDeviceId(),
        choice,
      );
    }
    await refreshConflicts();
    await refreshLocalState();
    if (credentialsRef.current) await syncNow();
  }, [refreshConflicts, refreshLocalState]);



  useEffect(() => {
    if (!ready) return;
    if (confirmedTrip) {
      void persistConfirmedTrip(confirmedTrip, deviceIdRef.current)
        .then(() => { if (credentialsRef.current) void syncNow(); })
        .catch(() => undefined);
    }
  }, [confirmedTrip, ready, syncNow]);

  useEffect(() => {
    if (!ready || !profileDirtyRef.current) return;
    profileDirtyRef.current = false;
    void saveLocalEntity(deviceIdRef.current, 'profile', 'personal', { buffer: draft.buffer })
      .then(() => credentialsRef.current ? syncNow() : undefined)
      .catch((error) => setSyncError(error instanceof Error ? error.message : '提前量未能保存。'));
  }, [draft.buffer, ready, syncNow]);

  useEffect(() => {
    if (!ready || !tasksDirtyRef.current) return;
    tasksDirtyRef.current = false;
    const entities = draft.tasks.map(studyTaskToEntity).filter((entity) => entity !== null);
    if (entities.length === 0) return;
    void Promise.all(entities.map((entity) => saveLocalEntity(
      deviceIdRef.current,
      'study_task',
      entity.entityId,
      entity.snapshot,
    ))).then(() => credentialsRef.current ? syncNow() : undefined)
      .catch((error) => setSyncError(error instanceof Error ? error.message : '学习待办未能同步。'));
  }, [draft.tasks, ready, syncNow]);

  useEffect(() => {
    if (!ready || !scheduleDirtyRef.current) return;
    scheduleDirtyRef.current = false;
    const courseTime = parseClock(draft.classTime);
    if (courseTime === null || !deviceIdRef.current) return;
    const edited = {
      weekdays: draft.scheduleDays,
      valid_from: draft.scheduleValidFrom,
      valid_to: draft.scheduleValidTo,
      time: courseTime,
      place: draft.goal,
      source: '手机课程安排',
    };
    const existing = scheduleIdRef.current
      ? [{ entity_id: scheduleIdRef.current, snapshot: scheduleSnapshotRef.current ?? {} }]
      : [];
    const update = scheduleToPersist(existing, edited);
    scheduleIdRef.current = update.entity_id;
    scheduleSnapshotRef.current = update.snapshot;
    void saveLocalEntity(deviceIdRef.current, 'schedule', update.entity_id, update.snapshot)
      .then(() => credentialsRef.current ? syncNow() : undefined)
      .catch((error) => setSyncError(error instanceof Error ? error.message : '课程安排未能保存。'));
  }, [draft.classTime, draft.goal, draft.scheduleDays, draft.scheduleValidFrom,
    draft.scheduleValidTo, ready, syncNow]);

  const persistPrefsV2 = useCallback(async (next: AppPrefsV2, commit = true) => {
    await Promise.all([
      saveAppPrefsV2(next),
      saveClientState('theme_mode', next.theme),
      saveClientState('active_campus_id', legacyCampusIdForV2(next.activeCampusId)),
      saveClientState('active_preset', 'default_demo'),
      saveClientState('mobility_mode', next.activeMobilityId === 'bike' ? 'bike'
        : next.activeMobilityId === 'snow' ? 'snow' : 'walk'),
    ]);
    if (commit) commitPrefsV2(next);
  }, [commitPrefsV2]);

  const selectCampusV2 = useCallback((id: string) => enqueueV2Mutation(async () => {
    const campuses = campusesV2Ref.current;
    const selected = campuses.find((campus) => campus.id === id);
    if (!selected) throw new Error('找不到所选校区。');
    const oldCampus = oldCampusForV2(selected);
    const currentLegacyCampuses = legacyCampusesRef.current;
    const nextLegacyCampuses = [...currentLegacyCampuses.filter((campus) => campus.id !== oldCampus.id), oldCampus];
    const nextPrefs = { ...prefsV2Ref.current, activeCampusId: selected.id };
    const catalog = await loadDraft<ScheduleCourse[]>(`course-catalog-${oldCampus.id}`) ?? [];
    await Promise.all([
      persistPrefsV2(nextPrefs, false),
      saveClientState('custom_campuses', nextLegacyCampuses),
      saveDraft(`course-catalog-${oldCampus.id}`, catalog),
    ]);
    commitPrefsV2(nextPrefs);
    setCustomCampuses(nextLegacyCampuses);
    legacyCampusesRef.current = nextLegacyCampuses;
    setActiveCampusId(oldCampus.id);
    setActivePresetState('default_demo');
    setDraft((current) => ({ ...current, start: oldCampus.defaultStart, goal: oldCampus.defaultGoal }));
    setCourseCatalog(catalog);
    courseCatalogRef.current = catalog;
    await reconcileAllScheduledDates();
  }), [enqueueV2Mutation, persistPrefsV2, commitPrefsV2, reconcileAllScheduledDates]);

  const saveCampusV2 = useCallback((
    campus: CampusProfileV2,
    options?: { updateOnly?: boolean; isCurrent?: () => boolean },
  ) => enqueueV2Mutation(async () => {
    if (options?.isCurrent && !options.isCurrent()) throw new Error('校区更新请求已失效。');
    const exists = campusesV2Ref.current.some((item) => item.id === campus.id);
    const isTombstoned = campusTombstonesRef.current.includes(campus.id);
    if (options?.updateOnly && (!exists || isTombstoned)) {
      return;
    }
    const nextCampuses = exists
      ? campusesV2Ref.current.map((item) => (item.id === campus.id ? campus : item))
      : [...campusesV2Ref.current, campus];
    const nextTombstones = campusTombstonesRef.current.filter((item) => item !== campus.id);
    await Promise.all([
      saveCampusesV2(nextCampuses),
      ...(nextTombstones.length !== campusTombstonesRef.current.length ? [saveCampusTombstones(nextTombstones)] : []),
    ]);
    if (nextTombstones.length !== campusTombstonesRef.current.length) {
      campusTombstonesRef.current = nextTombstones;
      setCampusTombstones(nextTombstones);
    }
    if (activeCampusV2IdRef.current === campus.id) {
      const oldCampus = oldCampusForV2(campus);
      const nextLegacyCampuses = [...legacyCampusesRef.current.filter((item) => item.id !== oldCampus.id), oldCampus];
      await saveClientState('custom_campuses', nextLegacyCampuses);
      legacyCampusesRef.current = nextLegacyCampuses;
      setCustomCampuses(nextLegacyCampuses);
      setActiveCampusId(oldCampus.id);
      setDraft((current) => ({ ...current, start: oldCampus.defaultStart, goal: oldCampus.defaultGoal }));
    }
    campusesV2Ref.current = nextCampuses;
    setCampusesV2(nextCampuses);
    await reconcileAllScheduledDates();
  }), [enqueueV2Mutation, reconcileAllScheduledDates]);

  const createCampusV2 = useCallback((input: {
    school: string;
    name: string;
    short?: string;
    startName?: string;
    goalName?: string;
  }) => enqueueV2Mutation(async () => {
    const created = createCustomCampusProfileV2({
      ...input,
      existingIds: [...campusesV2Ref.current.map((c) => c.id), ...campusTombstonesRef.current],
    });
    const nextCampuses = [...campusesV2Ref.current, created];
    const oldCampus = oldCampusForV2(created);
    const nextLegacyCampuses = [...legacyCampusesRef.current.filter((item) => item.id !== oldCampus.id), oldCampus];
    const nextPrefs: AppPrefsV2 = { ...prefsV2Ref.current, activeCampusId: created.id };
    const emptyCatalog: ScheduleCourse[] = [];
    await Promise.all([
      saveCampusesV2(nextCampuses),
      persistPrefsV2(nextPrefs, false),
      saveClientState('custom_campuses', nextLegacyCampuses),
      saveDraft(`course-catalog-${oldCampus.id}`, emptyCatalog),
    ]);
    campusesV2Ref.current = nextCampuses;
    setCampusesV2(nextCampuses);
    commitPrefsV2(nextPrefs);
    legacyCampusesRef.current = nextLegacyCampuses;
    setCustomCampuses(nextLegacyCampuses);
    setActiveCampusId(oldCampus.id);
    setActivePresetState('default_demo');
    setDraft((current) => ({ ...current, start: oldCampus.defaultStart, goal: oldCampus.defaultGoal }));
    courseCatalogRef.current = emptyCatalog;
    setCourseCatalog(emptyCatalog);
    return created;
  }), [enqueueV2Mutation, persistPrefsV2, commitPrefsV2]);

  const deleteCampusV2 = useCallback((id: string) => enqueueV2Mutation(async () => {
    const currentList = campusesV2Ref.current;
    if (currentList.length <= 1) {
      throw new Error('至少需保留 1 个校区档案，无法删除最后一个校区。');
    }
    if (!currentList.some((item) => item.id === id)) {
      throw new Error('未找到要删除的校区档案。');
    }
    const exec = tripExecRef.current;
    if (exec && exec.campusId === id && exec.phase !== 'class') {
      throw new Error('当前校区存在进行中的行程，请先完成或结束行程后再删除。');
    }
    const nextCampuses = currentList.filter((item) => item.id !== id);
    const nextTombstones = [...new Set([...campusTombstonesRef.current, id])];
    const deletingActive = activeCampusV2IdRef.current === id;
    const fallbackCampus = deletingActive ? nextCampuses[0] : (nextCampuses.find((item) => item.id === activeCampusV2IdRef.current) ?? nextCampuses[0]);
    const oldFallback = oldCampusForV2(fallbackCampus);
    const nextLegacyCampuses = [...legacyCampusesRef.current.filter((item) => item.id !== `custom:v2-${id}` && item.id !== oldFallback.id), oldFallback];
    const nextPrefs = deletingActive ? { ...prefsV2Ref.current, activeCampusId: fallbackCampus.id } : prefsV2Ref.current;
    const nextCatalog = deletingActive
      ? (await loadDraft<ScheduleCourse[]>(`course-catalog-${oldFallback.id}`) ?? [])
      : courseCatalogRef.current;

    await Promise.all([
      saveCampusesV2(nextCampuses),
      saveCampusTombstones(nextTombstones),
      saveClientState('custom_campuses', nextLegacyCampuses),
      ...(deletingActive ? [persistPrefsV2(nextPrefs, false)] : []),
    ]);
    campusesV2Ref.current = nextCampuses;
    setCampusesV2(nextCampuses);
    campusTombstonesRef.current = nextTombstones;
    setCampusTombstones(nextTombstones);
    legacyCampusesRef.current = nextLegacyCampuses;
    setCustomCampuses(nextLegacyCampuses);
    if (deletingActive) {
      commitPrefsV2(nextPrefs);
      setActiveCampusId(oldFallback.id);
      setActivePresetState('default_demo');
      setDraft((current) => ({ ...current, start: oldFallback.defaultStart, goal: oldFallback.defaultGoal }));
      courseCatalogRef.current = nextCatalog;
      setCourseCatalog(nextCatalog);
      await reconcileAllScheduledDates(scheduledBlocksRef.current, nextCatalog);
    }
    return {
      activeCampusId: fallbackCampus.id,
      campuses: nextCampuses,
      courseCatalog: nextCatalog,
    };
  }), [enqueueV2Mutation, persistPrefsV2, commitPrefsV2, reconcileAllScheduledDates]);

  const updateActiveCampusV2 = useCallback((updates: Partial<CampusProfileV2>) => enqueueV2Mutation(async () => {
    const current = campusesV2Ref.current.find((campus) => campus.id === activeCampusV2IdRef.current);
    if (!current) throw new Error('当前校区资料不可用。');
    const updated = { ...current, ...updates, updatedAt: new Date().toISOString() };
    const nextCampuses = [...campusesV2Ref.current.map((campus) => campus.id === current.id ? updated : campus)];
    await saveCampusesV2(nextCampuses);
    const oldCampus = oldCampusForV2(updated);
    const nextLegacyCampuses = [...legacyCampusesRef.current.filter((campus) => campus.id !== oldCampus.id), oldCampus];
    await saveClientState('custom_campuses', nextLegacyCampuses);
    campusesV2Ref.current = nextCampuses;
    setCampusesV2(nextCampuses);
    legacyCampusesRef.current = nextLegacyCampuses;
    setCustomCampuses(nextLegacyCampuses);
    setActiveCampusId(oldCampus.id);
    setDraft((draftState) => ({ ...draftState, start: oldCampus.defaultStart, goal: oldCampus.defaultGoal }));
    await reconcileAllScheduledDates();
  }), [enqueueV2Mutation, reconcileAllScheduledDates]);

  const updatePrefsV2 = useCallback((updates: Partial<AppPrefsV2>) => enqueueV2Mutation(async () => {
    const next = { ...prefsV2Ref.current, ...updates };
    if (updates.activeCampusId && !campusesV2Ref.current.some((campus) => campus.id === updates.activeCampusId)) {
      throw new Error('偏好设置引用了不存在的校区。');
    }
    if (updates.activeMobilityId && !mobilityProfilesRef.current.some((profile) => profile.id === updates.activeMobilityId)) {
      throw new Error('偏好设置引用了不存在的通行方式。');
    }
    await persistPrefsV2(next);
    if (updates.activeCampusId && updates.activeCampusId !== activeCampusV2IdRef.current) {
      const selected = campusesV2Ref.current.find((campus) => campus.id === updates.activeCampusId)!;
      const oldCampus = oldCampusForV2(selected);
      const nextLegacyCampuses = [...legacyCampusesRef.current.filter((campus) => campus.id !== oldCampus.id), oldCampus];
      await saveClientState('custom_campuses', nextLegacyCampuses);
      legacyCampusesRef.current = nextLegacyCampuses;
      setCustomCampuses(nextLegacyCampuses);
      setActiveCampusId(oldCampus.id);
      setActivePresetState('default_demo');
      setDraft((draftState) => ({ ...draftState, start: oldCampus.defaultStart, goal: oldCampus.defaultGoal }));
    }
    if (updates.activeMobilityId) {
      const mode = updates.activeMobilityId === 'bike' ? 'bike' : updates.activeMobilityId === 'snow' ? 'snow' : 'walk';
      setMobilityState(mode);
      await saveClientState('mobility_mode', mode);
    }
    if (updates.activeCampusId || updates.activeMobilityId || updates.minGapThresholdMin !== undefined) {
      await reconcileAllScheduledDates();
    }
  }), [enqueueV2Mutation, persistPrefsV2, reconcileAllScheduledDates]);

  const selectMobilityProfile = useCallback((id: string) => enqueueV2Mutation(async () => {
    const mobility = mobilityProfilesRef.current.find((profile) => profile.id === id);
    if (!mobility) throw new Error('找不到所选通行方式。');
    const execution = tripExecRef.current;
    if (execution && execution.phase !== 'class' && execution.phase !== 'finish') {
      const campus = campusesV2Ref.current.find((item) => item.id === execution.campusId);
      if (!campus) throw new Error('行程所属校区资料已不可用。');
      await persistExecution(replanActiveExecutionForMobility(campus, execution, mobility, new Date()));
    }
    await persistPrefsV2({ ...prefsV2Ref.current, activeMobilityId: id });
    setMobilityState(id === 'bike' ? 'bike' : id === 'snow' ? 'snow' : 'walk');
    await reconcileAllScheduledDates();
  }), [enqueueV2Mutation, persistPrefsV2, persistExecution, reconcileAllScheduledDates]);

  const upsertMobilityProfileV2 = useCallback((profile: MobilityProfile) => enqueueV2Mutation(async () => {
    const nextProfiles = upsertMobilityProfile(mobilityProfilesRef.current, profile);
    const nextTombstones = mobilityTombstonesRef.current.filter((item) => item !== profile.id);
    await Promise.all([
      saveMobilityProfiles(nextProfiles),
      ...(nextTombstones.length !== mobilityTombstonesRef.current.length ? [saveMobilityTombstones(nextTombstones)] : []),
    ]);
    if (nextTombstones.length !== mobilityTombstonesRef.current.length) {
      mobilityTombstonesRef.current = nextTombstones;
      setMobilityTombstones(nextTombstones);
    }
    mobilityProfilesRef.current = nextProfiles;
    setMobilityProfiles(nextProfiles);
    if (activeMobilityIdRef.current === profile.id) await reconcileAllScheduledDates();
  }), [enqueueV2Mutation, reconcileAllScheduledDates]);

  const deleteMobilityProfileV2 = useCallback((id: string) => enqueueV2Mutation(async () => {
    const currentProfiles = mobilityProfilesRef.current;
    if (currentProfiles.length <= 1) {
      throw new Error('至少需保留 1 种通行方式，无法删除最后一种。');
    }
    if (!currentProfiles.some((item) => item.id === id)) {
      throw new Error('未找到要删除的通行方式。');
    }
    const exec = tripExecRef.current;
    if (exec && exec.mobilityId === id && exec.phase !== 'class' && exec.phase !== 'finish') {
      throw new Error('进行中的行程正在使用此通行方式，请先切换方式或结束行程。');
    }
    const nextProfiles = removeMobilityProfile(currentProfiles, id);
    const nextTombstones = [...new Set([...mobilityTombstonesRef.current, id])];
    const deletingActive = activeMobilityIdRef.current === id;
    const fallbackId = deletingActive ? nextProfiles[0].id : activeMobilityIdRef.current;
    const nextPrefs = deletingActive ? { ...prefsV2Ref.current, activeMobilityId: fallbackId } : prefsV2Ref.current;
    await Promise.all([
      saveMobilityProfiles(nextProfiles),
      saveMobilityTombstones(nextTombstones),
      ...(deletingActive ? [persistPrefsV2(nextPrefs, false)] : []),
    ]);
    mobilityProfilesRef.current = nextProfiles;
    setMobilityProfiles(nextProfiles);
    mobilityTombstonesRef.current = nextTombstones;
    setMobilityTombstones(nextTombstones);
    if (deletingActive) {
      commitPrefsV2(nextPrefs);
      setMobilityState(fallbackId === 'bike' ? 'bike' : fallbackId === 'snow' ? 'snow' : 'walk');
      await reconcileAllScheduledDates();
    }
    return { activeMobilityId: fallbackId, profiles: nextProfiles };
  }), [enqueueV2Mutation, persistPrefsV2, commitPrefsV2, reconcileAllScheduledDates]);

  const updateRestRules = useCallback((updates: Partial<RestRules>) => enqueueV2Mutation(async () => {
    const next = normalizeRestRulesLunchV2({ ...restRulesRef.current, ...updates });
    if (!/^\d{2}:\d{2}$/.test(next.lunchStart) || !/^\d{2}:\d{2}$/.test(next.lunchEnd)
        || !/^\d{2}:\d{2}$/.test(next.quietStart) || !/^\d{2}:\d{2}$/.test(next.quietEnd)
        || !Number.isInteger(next.maxConsecutiveBlocks) || next.maxConsecutiveBlocks < 1
        || next.maxConsecutiveBlocks > 12) throw new Error('请检查休息时段和连续课时上限。');
    await saveRestRules(next);
    restRulesRef.current = next;
    setRestRules(next);
    await reconcileAllScheduledDates();
  }), [enqueueV2Mutation, reconcileAllScheduledDates]);

  const saveCourseCatalog = useCallback((courses: ScheduleCourse[],
    targetCampusId = activeCampusV2IdRef.current,
    options?: CatalogWriteOptions,
  ) => enqueueV2Mutation(async () => {
    if (!Array.isArray(courses)) throw new Error('课程目录格式无效。');
    if (!campusesV2Ref.current.some((item) => item.id === targetCampusId)) throw new Error('找不到要同步课程的校区。');
    return persistCampusCourseCatalog(targetCampusId, courses, options, {
      load: loadDraft<ScheduleCourse[]>,
      save: saveDraft,
      getActiveCampusId: () => activeCampusV2IdRef.current,
      publish: async (next) => {
        courseCatalogRef.current = next;
        setCourseCatalog(next);
        await reconcileAllScheduledDates(scheduledBlocksRef.current, next);
      },
    });
  }), [enqueueV2Mutation, reconcileAllScheduledDates]);

  const addManualCourse = useCallback((input: ManualCourseInput) => enqueueV2Mutation(async () => {
    const course = buildManualCourse(input);
    const next = upsertManualCourseInCatalog(courseCatalogRef.current, course);
    const campus = oldCampusForV2(campusesV2Ref.current.find((item) => item.id === activeCampusV2IdRef.current)
      ?? campusesV2Ref.current[0]);
    await saveDraft(`course-catalog-${campus.id}`, next);
    courseCatalogRef.current = next;
    setCourseCatalog(next);
    await reconcileAllScheduledDates(scheduledBlocksRef.current, next);
  }), [enqueueV2Mutation, reconcileAllScheduledDates]);

  const removeCourseAt = useCallback((index: number) => enqueueV2Mutation(async () => {
    if (!Number.isInteger(index) || index < 0 || index >= courseCatalogRef.current.length) return;
    const next = courseCatalogRef.current.filter((_, position) => position !== index);
    const campus = oldCampusForV2(campusesV2Ref.current.find((item) => item.id === activeCampusV2IdRef.current)
      ?? campusesV2Ref.current[0]);
    await saveDraft(`course-catalog-${campus.id}`, next);
    courseCatalogRef.current = next;
    setCourseCatalog(next);
    await reconcileAllScheduledDates(scheduledBlocksRef.current, next);
  }), [enqueueV2Mutation, reconcileAllScheduledDates]);

  const addCustomPhrase = useCallback((kind: CustomPhraseKind, text: string) => enqueueV2Mutation(async () => {
    const value = text.trim();
    if (!value) throw new Error('短语不能为空。');
    const phrase: CustomPhrase = { id: Crypto.randomUUID(), kind, text: value, createdAt: new Date().toISOString() };
    await persistCustomPhrase(phrase);
    const next = [...customPhrasesRef.current, phrase];
    customPhrasesRef.current = next;
    setCustomPhrases(next);
  }), [enqueueV2Mutation]);

  const removeCustomPhrase = useCallback((id: string) => enqueueV2Mutation(async () => {
    const phrase = customPhrasesRef.current.find((item) => item.id === id);
    if (!phrase || phrase.builtin) return;
    await deleteCustomPhrase(id);
    const next = customPhrasesRef.current.filter((item) => item.id !== id);
    customPhrasesRef.current = next;
    setCustomPhrases(next);
  }), [enqueueV2Mutation]);

  const refreshPresetPhraseState = useCallback(async (kind: CustomPhraseKind = 'lazy') => {
    const next = await listCustomPhrases();
    customPhrasesRef.current = next;
    setCustomPhrases(next);
    return listPresetPhraseRecords(kind);
  }, []);

  const savePresetPhrase = useCallback((input: { id?: string; kind?: CustomPhraseKind; text: string }) => enqueueV2Mutation(async () => {
    await persistPresetPhrase(input);
    return refreshPresetPhraseState(input.kind ?? 'lazy');
  }), [enqueueV2Mutation, refreshPresetPhraseState]);

  const setPresetPhraseDeleted = useCallback((id: string, deleted: boolean) => enqueueV2Mutation(async () => {
    const kind = id.startsWith('builtin:incident:') ? 'incident' : 'lazy';
    await persistPresetPhraseDeleted(kind, id, deleted);
    return refreshPresetPhraseState(kind);
  }), [enqueueV2Mutation, refreshPresetPhraseState]);

  const deletePresetPhrase = useCallback((id: string) => enqueueV2Mutation(async () => {
    const kind = id.startsWith('builtin:incident:') ? 'incident' : 'lazy';
    const phrase = (await listPresetPhraseRecords(kind)).find((item) => item.id === id);
    if (!phrase) throw new Error('预设已不存在，请刷新后重试。');
    if (phrase.builtin) await persistPresetPhraseDeleted(kind, id, true);
    else await deleteCustomPhrase(id);
    return refreshPresetPhraseState(kind);
  }), [enqueueV2Mutation, refreshPresetPhraseState]);

  const restoreDefaultPhrases = useCallback((kind?: CustomPhraseKind) => enqueueV2Mutation(async () => {
    await persistRestoreDefaultPhrases(kind);
    return refreshPresetPhraseState(kind ?? 'lazy');
  }), [enqueueV2Mutation, refreshPresetPhraseState]);

  const resolveEvolutionProposal = useCallback((id: string, decision: 'accepted' | 'rejected') => enqueueV2Mutation(async () => {
    const proposal = evolutionProposalsRef.current.find((item) => item.id === id);
    if (!proposal || proposal.status !== 'pending') throw new Error('这条进化提案已处理或不存在。');
    let nextCampuses = campusesV2Ref.current;
    let nextProfiles = mobilityProfilesRef.current;
    let nextRest = restRulesRef.current;
    let nextMemories = l3MemoriesRef.current;
    if (decision === 'accepted') {
      let payload: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(proposal.payloadJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        payload = parsed as Record<string, unknown>;
      } catch { throw new Error('提案内容无法解析，未应用更改。'); }
      const campusId = typeof payload.campusId === 'string' ? payload.campusId : activeCampusV2IdRef.current;
      const campus = nextCampuses.find((item) => item.id === campusId);
      const isV2EnginePayload = (proposal.kind === 'speed_calibration' && typeof payload.nextRatio === 'number')
        || (proposal.kind === 'peak_queue' && typeof payload.bucket === 'string' && typeof payload.minutes === 'number')
        || (proposal.kind === 'schedule_habit' && typeof payload.scope === 'string' && typeof payload.topicKey === 'string')
        || (proposal.kind === 'place_alias' && typeof payload.alias === 'string');
      if (isV2EnginePayload) {
        const targetCampus = campus ?? nextCampuses[0];
        if (!targetCampus) throw new Error('提案引用的校区不存在。');
        const applied = applyAcceptedEvolutionProposal(proposal, {
          campus: targetCampus,
          mobilityProfiles: nextProfiles,
          l3Memories: nextMemories,
        });
        if (applied.campus !== targetCampus) {
          nextCampuses = nextCampuses.map((item) => (item.id === applied.campus.id ? applied.campus : item));
        }
        nextProfiles = applied.mobilityProfiles;
        nextMemories = applied.l3Memories;
      } else {
        if (proposal.kind !== 'schedule_habit' && !campus) throw new Error('提案引用的校区不存在。');
        if (proposal.kind === 'speed_calibration') {
          const mobilityId = typeof payload.mobilityId === 'string' ? payload.mobilityId : activeMobilityIdRef.current;
          const current = nextProfiles.find((item) => item.id === mobilityId);
          const speed = payload.speedKmh;
          const ratio = payload.ratio;
          if (!current || (typeof speed !== 'number' && typeof ratio !== 'number')
              || (speed !== undefined && (typeof speed !== 'number' || speed <= 0))
              || (ratio !== undefined && (typeof ratio !== 'number' || ratio <= 0))) {
            throw new Error('速度校准提案缺少有效的通行方式或新速度。');
          }
          const speedKmh = typeof speed === 'number' ? speed
            : ratioToSpeed(ratio as number);
          const ratioValue = typeof ratio === 'number' ? ratio : speedToRatio(speedKmh);
          nextProfiles = upsertMobilityProfile(nextProfiles, {
            ...current, speedKmh, ratio: ratioValue,
            ...(typeof payload.overheadMin === 'number' ? { overheadMin: payload.overheadMin } : {}),
          });
        } else if (proposal.kind === 'peak_queue') {
          if (!campus || typeof payload.nodeId !== 'string' || typeof payload.peakQueue !== 'string') {
            throw new Error('排队修正提案缺少有效的建筑或排队基线。');
          }
          const node = campus.nodes.find((item) => item.id === payload.nodeId);
          if (!node) throw new Error('提案引用的建筑不存在。');
          const buckets = payload.queueBuckets;
          if (buckets !== undefined && (!buckets || typeof buckets !== 'object'
              || !['normal', 'lunch', 'evening'].every((key) => typeof (buckets as Record<string, unknown>)[key] === 'number'
                && Number((buckets as Record<string, unknown>)[key]) >= 0))) {
            throw new Error('排队修正提案包含无效的时间段数值。');
          }
          const updated = { ...campus, updatedAt: new Date().toISOString(), nodes: campus.nodes.map((item) => item.id === node.id
            ? { ...item, peakQueue: payload.peakQueue as string, ...(buckets ? { queueBuckets: buckets as NonNullable<typeof item.queueBuckets> } : {}) }
            : item) };
          nextCampuses = nextCampuses.map((item) => item.id === updated.id ? updated : item);
        } else if (proposal.kind === 'place_alias') {
          if (!campus || typeof payload.nodeId !== 'string' || !Array.isArray(payload.aliases)
              || payload.aliases.some((alias) => typeof alias !== 'string')) throw new Error('地点别名提案内容无效。');
          const node = campus.nodes.find((item) => item.id === payload.nodeId);
          if (!node) throw new Error('提案引用的建筑不存在。');
          const updated = { ...campus, updatedAt: new Date().toISOString(), nodes: campus.nodes.map((item) => item.id === node.id
            ? { ...item, aliases: [...new Set([...item.aliases, ...(payload.aliases as string[]).map((alias) => alias.trim()).filter(Boolean)])] }
            : item) };
          nextCampuses = nextCampuses.map((item) => item.id === updated.id ? updated : item);
        } else if (proposal.kind === 'schedule_habit') {
          const patch = payload.restRules;
          if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('习惯提案缺少休息规则更改。');
          const proposed = normalizeRestRulesLunchV2({ ...nextRest, ...(patch as Partial<RestRules>) });
          if (!['relaxed', 'balanced', 'sprint'].includes(proposed.pressure)
              || !/^\d{2}:\d{2}$/.test(proposed.lunchStart) || !/^\d{2}:\d{2}$/.test(proposed.lunchEnd)
              || !/^\d{2}:\d{2}$/.test(proposed.quietStart) || !/^\d{2}:\d{2}$/.test(proposed.quietEnd)
              || !Number.isInteger(proposed.maxConsecutiveBlocks) || proposed.maxConsecutiveBlocks < 1
              || proposed.maxConsecutiveBlocks > 12) throw new Error('习惯提案包含无效的休息规则。');
          nextRest = proposed;
        }
      }
    }
    const nextProposals = evolutionProposalsRef.current.map((item) => item.id === id
      ? { ...item, status: decision, resolvedAt: new Date().toISOString() } : item);
    const writes: Promise<void>[] = [saveEvolutionProposals(nextProposals)];
    if (decision === 'accepted' && nextCampuses !== campusesV2Ref.current) {
      writes.push(saveCampusesV2(nextCampuses));
      const selected = nextCampuses.find((campus) => campus.id === activeCampusV2IdRef.current);
      if (selected) writes.push(saveClientState('custom_campuses', [
        ...legacyCampusesRef.current.filter((item) => item.id !== oldCampusForV2(selected).id), oldCampusForV2(selected),
      ]));
    }
    if (decision === 'accepted' && nextProfiles !== mobilityProfilesRef.current) writes.push(saveMobilityProfiles(nextProfiles));
    if (decision === 'accepted' && nextRest !== restRulesRef.current) writes.push(saveRestRules(nextRest));
    if (decision === 'accepted' && nextMemories !== l3MemoriesRef.current) writes.push(saveL3Memories(nextMemories));
    await Promise.all(writes);
    evolutionProposalsRef.current = nextProposals;
    setEvolutionProposals(nextProposals);
    if (nextCampuses !== campusesV2Ref.current) {
      campusesV2Ref.current = nextCampuses;
      setCampusesV2(nextCampuses);
      const selected = nextCampuses.find((campus) => campus.id === activeCampusV2IdRef.current);
      if (selected) {
        const oldCampus = oldCampusForV2(selected);
        const nextLegacy = [...legacyCampusesRef.current.filter((item) => item.id !== oldCampus.id), oldCampus];
        legacyCampusesRef.current = nextLegacy;
        setCustomCampuses(nextLegacy);
        setDraft((current) => ({ ...current, start: oldCampus.defaultStart, goal: oldCampus.defaultGoal }));
      }
    }
    if (nextProfiles !== mobilityProfilesRef.current) { mobilityProfilesRef.current = nextProfiles; setMobilityProfiles(nextProfiles); }
    if (nextRest !== restRulesRef.current) { restRulesRef.current = nextRest; setRestRules(nextRest); }
    if (nextMemories !== l3MemoriesRef.current) { l3MemoriesRef.current = nextMemories; setL3Memories(nextMemories); }
  }), [enqueueV2Mutation]);

  const runEvolutionAnalysis = useCallback(() => enqueueV2Mutation(async () => {
    const campus = campusesV2Ref.current.find((item) => item.id === activeCampusV2IdRef.current) ?? campusesV2Ref.current[0];
    if (!campus) return 0;
    const samples = await listEpisodicSamples({ campusId: campus.id });
    const generated = generateEvolutionProposalsFromSamples({
      campus,
      mobilityProfiles: mobilityProfilesRef.current,
      samples,
      existingProposals: evolutionProposalsRef.current,
    });
    if (!generated.length) return 0;
    const next = [...generated, ...evolutionProposalsRef.current];
    await saveEvolutionProposals(next);
    evolutionProposalsRef.current = next;
    setEvolutionProposals(next);
    return generated.length;
  }), [enqueueV2Mutation]);

  const upsertL3MemoryV2 = useCallback((input: UpsertL3MemoryInput) => enqueueV2Mutation(async () => {
    const next = upsertL3Memory(l3MemoriesRef.current, input);
    await saveL3Memories(next);
    l3MemoriesRef.current = next;
    setL3Memories(next);
  }), [enqueueV2Mutation]);

  const removeL3MemoryV2 = useCallback((id: string) => enqueueV2Mutation(async () => {
    const next = removeL3Memory(l3MemoriesRef.current, id);
    await saveL3Memories(next);
    l3MemoriesRef.current = next;
    setL3Memories(next);
  }), [enqueueV2Mutation]);

  const clearL3MemoriesV2 = useCallback(() => enqueueV2Mutation(async () => {
    const next = clearL3Memories();
    await saveL3Memories(next);
    l3MemoriesRef.current = next;
    setL3Memories(next);
  }), [enqueueV2Mutation]);

  const offlineReminders = useMemo(() => {
    const campus = campusesV2.find((item) => item.id === activeCampusV2Id) ?? campusesV2[0];
    const mobilityItem = mobilityProfiles.find((item) => item.id === activeMobilityId) ?? mobilityProfiles[0];
    if (!campus || !mobilityItem) return [];
    return buildOfflineReminderPlan({
      courses: courseCatalog,
      dayOverrides,
      events: eventsV2,
      activeTripExec,
      campus,
      mobility: mobilityItem,
      bufferMin: draft.buffer,
    });
  }, [courseCatalog, dayOverrides, eventsV2, activeTripExec, campusesV2, activeCampusV2Id, mobilityProfiles, activeMobilityId, draft.buffer]);

  const computeLiveSnapshot = useCallback((now: number) => {
    const campus = campusesV2.find((item) => item.id === activeCampusV2Id) ?? campusesV2[0];
    const mobilityItem = mobilityProfiles.find((item) => item.id === activeMobilityId) ?? mobilityProfiles[0];
    if (!campus || !mobilityItem) {
      return computeLiveScheduleSnapshot({
        now,
        courses: [],
        overrides: [],
        scheduledBlocks: [],
        events: [],
        campus: DEFAULT_CAMPUS_PROFILES_V2[0],
        mobility: DEFAULT_MOBILITY_PROFILES[0],
        restRules,
        focusSession: liveFocusSession,
        activeTrip: activeTripExec,
      });
    }
    return computeLiveScheduleSnapshot({
      now,
      courses: courseCatalog,
      overrides: dayOverrides.filter((item) => !item.campusId || item.campusId === activeCampusV2Id),
      scheduledBlocks,
      events: eventsV2,
      campus,
      periodPrefs: { season: prefsV2.season, periodShiftMin: prefsV2.periodShiftMin },
      mobility: mobilityItem,
      restRules,
      focusSession: liveFocusSession,
      activeTrip: activeTripExec,
    });
  }, [activeCampusV2Id, activeTripExec, campusesV2, courseCatalog, dayOverrides, eventsV2, liveFocusSession, mobilityProfiles, activeMobilityId, prefsV2.season, prefsV2.periodShiftMin, restRules, scheduledBlocks]);

  const liveScheduleSnapshot = useMemo(
    () => computeLiveSnapshot(liveNow),
    [computeLiveSnapshot, liveNow],
  );

  const syncFocusForLive = useCallback((session: LiveFocusSession | null) => {
    liveFocusSessionRef.current = session;
    setLiveFocusSession(session);
  }, []);

  const applyLiveSchedule = useCallback(async (snapshot: LiveScheduleSnapshot, prefs: AppPrefsV2) => {
    if (!v2Ready || !prefs.notifications || prefs.liveReminderEnabled === false || (!snapshot.active && !snapshot.todayTimeline?.some((segment) => segment.phase !== 'quiet'))) {
      await stopLiveScheduleAsync();
      return;
    }
    const capabilities = await getLiveReminderCapabilitiesAsync();
    if (!capabilities.notificationsGranted) {
      await stopLiveScheduleAsync();
      return;
    }
    await updateLiveScheduleAsync({
      ...snapshot,
      overlayEnabled: Boolean(prefs.floatingCapsuleEnabled),
    });
  }, [v2Ready]);

  const syncLiveScheduleNow = useCallback(async (prefsPatch?: Partial<AppPrefsV2>) => {
    const nextPrefs = { ...prefsV2Ref.current, ...prefsPatch };
    const focusSession = liveFocusSessionRef.current;
    const snapshot = computeLiveScheduleSnapshot({
      now: Date.now(),
      courses: courseCatalogRef.current,
      overrides: dayOverridesRef.current.filter((item) => !item.campusId || item.campusId === activeCampusV2IdRef.current),
      scheduledBlocks: scheduledBlocksRef.current,
      events: eventsV2Ref.current,
      campus: campusesV2Ref.current.find((item) => item.id === activeCampusV2IdRef.current) ?? campusesV2Ref.current[0],
      periodPrefs: nextPrefs,
      mobility: mobilityProfilesRef.current.find((item) => item.id === activeMobilityIdRef.current) ?? mobilityProfilesRef.current[0],
      restRules: restRulesRef.current,
      focusSession,
      activeTrip: tripExecRef.current,
    });
    await applyLiveSchedule(snapshot, nextPrefs);
  }, [applyLiveSchedule]);

  useEffect(() => {
    if (!v2Ready) return;
    const version = ++liveSyncVersionRef.current;
    liveSyncQueueRef.current = liveSyncQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        if (version !== liveSyncVersionRef.current) return;
        await applyLiveSchedule(liveScheduleSnapshot, prefsV2);
      });
    return () => {
      if (liveSyncVersionRef.current === version) liveSyncVersionRef.current += 1;
    };
  }, [applyLiveSchedule, liveScheduleSnapshot, prefsV2, v2Ready]);

  const syncOfflineRemindersNow = useCallback(async () => {
    return syncOfflineRemindersToDevice(offlineReminders, prefsV2.notifications);
  }, [offlineReminders, prefsV2.notifications]);

  useEffect(() => {
    if (!v2Ready) return;
    void syncOfflineRemindersToDevice(offlineReminders, prefsV2.notifications).catch(() => undefined);
  }, [v2Ready, offlineReminders, prefsV2.notifications]);

  const exportPersonalBackupJson = useCallback(async () => {
    await v2LoadGateRef.current;
    await v2MutationQueueRef.current;
    const [dayOverrides, events, scheduledBlocks] = await Promise.all([
      loadDayOverrides(), listEvents(), listScheduledBlocks(),
    ]);
    const courseCatalogsByCampus = await loadCourseCatalogs(
      campusesV2Ref.current.map(({ id }) => id), loadDraft<ScheduleCourse[]>,
    );
    const snapshot = {
      courseCatalogsByCampus,
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      prefs: prefsV2Ref.current,
      restRules: restRulesRef.current,
      campuses: campusesV2Ref.current,
      mobilityProfiles: mobilityProfilesRef.current,
      dayOverrides,
      events,
      scheduledBlocks,
      l3Memories: l3MemoriesRef.current,
      evolutionProposals: evolutionProposalsRef.current,
      customPhrases: await listCustomPhrases(),
      campusTombstones: campusTombstonesRef.current,
      mobilityTombstones: mobilityTombstonesRef.current,
      courseCatalog: courseCatalogRef.current,
    };
    return JSON.stringify(snapshot, null, 2);
  }, []);

  const importPersonalBackupJson = useCallback((json: string) => enqueueV2Mutation(async () => {
    let snapshot: PersonalBackupSnapshotV2 & { courseCatalog?: ScheduleCourse[]; courseCatalogsByCampus?: Record<string, ScheduleCourse[]> };
    try { snapshot = parsePersonalBackup(JSON.parse(json) as unknown); }
    catch (error) {
      throw new Error(error instanceof Error ? error.message : '个人备份 JSON 无法解析。');
    }
    const importedPhrases = [...snapshot.customPhrases];
    for (const builtIn of (await listCustomPhrases()).filter((phrase) => phrase.builtin)
      .filter((phrase) => !importedPhrases.some((item) => item.id === phrase.id))) importedPhrases.push(builtIn);
    const importedCampusTombstones = Array.isArray(snapshot.campusTombstones)
      ? snapshot.campusTombstones.filter((id): id is string => typeof id === 'string')
      : [];
    const importedMobilityTombstones = Array.isArray(snapshot.mobilityTombstones)
      ? snapshot.mobilityTombstones.filter((id): id is string => typeof id === 'string')
      : [];
    const importedRestRules = normalizeRestRulesLunchV2(snapshot.restRules);
    const prefs = { ...snapshot.prefs, allowLanSync: snapshot.prefs.allowLanSync === true };
    const { campuses, mobilityProfiles: profiles, dayOverrides: days, events,
      scheduledBlocks: blocks, l3Memories: memories, evolutionProposals: proposals } = snapshot;
    const catalogs = restoreCourseCatalogs(campuses.map(({ id }) => id), prefs.activeCampusId,
      snapshot.courseCatalogsByCampus, snapshot.courseCatalog);
    const targetCatalog = catalogs[prefs.activeCampusId];
    const database = await getDatabase();
    await database.withExclusiveTransactionAsync(async (db) => {
      const rules = importedRestRules;
      const phrases = importedPhrases;
      await saveCampusesV2(campuses, db);
      await saveMobilityProfiles(profiles, db);
      await saveAppPrefsV2(prefs, db);
      await saveRestRules(rules, db);
      await saveDayOverrides(days, db);
      await saveL3Memories(memories, db);
      await saveEvolutionProposals(proposals, db);
      const wantedPhraseIds = new Set(phrases.map((phrase) => phrase.id));
      const presentPhrases = await listCustomPhrases(undefined, db);
      for (const phrase of presentPhrases) if (!wantedPhraseIds.has(phrase.id)) await deleteCustomPhrase(phrase.id, db);
      for (const phrase of phrases) await persistCustomPhrase(phrase, db);
      const wantedEvents = new Set(events.map((event) => event.id));
      const presentEvents = await listEvents(db);
      for (const event of presentEvents) if (!wantedEvents.has(event.id)) await deleteEvent(event.id, db);
      for (const event of events) await upsertEvent(event, db);
      const wantedBlocks = new Set(blocks.map((block) => block.id));
      const presentBlocks = await listScheduledBlocks(undefined, db);
      for (const block of presentBlocks) if (!wantedBlocks.has(block.id)) await deleteScheduledBlock(block.id, db);
      for (const block of blocks) await upsertScheduledBlock(block, db);
      const campus = oldCampusForV2(campuses.find((item) => item.id === prefs.activeCampusId)!);
      await db.runAsync("DELETE FROM drafts WHERE key GLOB 'course-catalog-*'");
      for (const [id, catalog] of Object.entries(catalogs)) await saveDraft(courseCatalogDraftKey(id), catalog, db);
      await saveClientState('custom_campuses', campuses.map(oldCampusForV2), db);
      await saveClientState('active_campus_id', campus.id, db);
      await saveClientState('active_preset', 'default_demo', db);
      await saveClientState('theme_mode', prefs.theme, db);
      await saveClientState('mobility_mode', prefs.activeMobilityId === 'bike' ? 'bike'
        : prefs.activeMobilityId === 'snow' ? 'snow' : 'walk', db);
      await saveCampusTombstones(importedCampusTombstones, db);
      await saveMobilityTombstones(importedMobilityTombstones, db);
      await saveEventsInitialized(true, db);
      await saveDraft('slotgrid_webview_snapshot', null, db);
    });
    campusTombstonesRef.current = importedCampusTombstones;
    setCampusTombstones(importedCampusTombstones);
    mobilityTombstonesRef.current = importedMobilityTombstones;
    setMobilityTombstones(importedMobilityTombstones);
    eventsInitializedRef.current = true;
    setEventsInitialized(true);
    const selectedCampus = snapshot.campuses.find((campus) => campus.id === snapshot.prefs.activeCampusId)!;
    const legacyCampus = oldCampusForV2(selectedCampus);
    const selectedMobility = snapshot.mobilityProfiles.find((profile) => profile.id === snapshot.prefs.activeMobilityId)!;
    const nextLegacyCampuses = snapshot.campuses.map(oldCampusForV2);
    setLanSyncAllowed(prefs.allowLanSync);
    prefsV2Ref.current = prefs;
    setPrefsV2(prefs);
    setThemeModeState(snapshot.prefs.theme);
    campusesV2Ref.current = snapshot.campuses;
    setCampusesV2(snapshot.campuses);
    activeCampusV2IdRef.current = snapshot.prefs.activeCampusId;
    setActiveCampusV2Id(snapshot.prefs.activeCampusId);
    mobilityProfilesRef.current = snapshot.mobilityProfiles;
    setMobilityProfiles(snapshot.mobilityProfiles);
    activeMobilityIdRef.current = snapshot.prefs.activeMobilityId;
    setActiveMobilityId(snapshot.prefs.activeMobilityId);
    setMobilityState(selectedMobility.id === 'bike' ? 'bike' : selectedMobility.id === 'snow' ? 'snow' : 'walk');
    restRulesRef.current = importedRestRules;
    setRestRules(importedRestRules);
    l3MemoriesRef.current = snapshot.l3Memories;
    setL3Memories(snapshot.l3Memories);
    evolutionProposalsRef.current = snapshot.evolutionProposals;
    setEvolutionProposals(snapshot.evolutionProposals);
    customPhrasesRef.current = importedPhrases;
    setCustomPhrases(importedPhrases);
    dayOverridesRef.current = snapshot.dayOverrides;
    setDayOverrides(snapshot.dayOverrides);
    eventsV2Ref.current = snapshot.events;
    setEventsV2(snapshot.events);
    scheduledBlocksRef.current = snapshot.scheduledBlocks;
    setScheduledBlocks(snapshot.scheduledBlocks);
    courseCatalogRef.current = targetCatalog;
    setCourseCatalog(targetCatalog);
    legacyCampusesRef.current = nextLegacyCampuses;
    setCustomCampuses(nextLegacyCampuses);
    setActiveCampusId(legacyCampus.id);
    setActivePresetState('default_demo');
    setDraft((current) => ({ ...current, start: legacyCampus.defaultStart, goal: legacyCampus.defaultGoal }));
    setBackupRestoreRevision((revision) => revision + 1);
  }), [enqueueV2Mutation]);

  const currentStandbyOriginNodeId = standbyOrigins[activeCampusV2Id] ?? null;
  const setStandbyOriginNodeId = useCallback((nodeId: string | null) => enqueueV2Mutation(async () => {
    const campusId = activeCampusV2IdRef.current;
    const campus = campusesV2Ref.current.find((item) => item.id === campusId);
    if (nodeId !== null && !campus?.nodes.some((node) => node.id === nodeId)) {
      throw new Error('请选择当前校区中有效的建筑。');
    }
    const next = { ...standbyOriginsRef.current };
    if (nodeId === null) delete next[campusId];
    else next[campusId] = nodeId;
    await saveClientState('sg_v2_standby_origins', next);
    standbyOriginsRef.current = next;
    setStandbyOrigins(next);
  }), [enqueueV2Mutation]);

  const startTripExecution = useCallback((execution: ActiveTripExecution) => enqueueV2Mutation(async () => {
    if (!campusesV2Ref.current.some((campus) => campus.id === execution.campusId)) {
      throw new Error('行程引用的校区资料已不可用。');
    }
    if (!mobilityProfilesRef.current.some((profile) => profile.id === execution.mobilityId)) {
      throw new Error('行程引用的通行方式已不可用。');
    }
    await persistExecution(execution);
  }), [enqueueV2Mutation, persistExecution]);

  const updateStopCredential = useCallback((stopId: string, credential: EventCredential, nodeId?: string) => enqueueV2Mutation(async () => {
    const current = tripExecRef.current;
    if (!current) return;
    const campus = campusesV2Ref.current.find((item) => item.id === current.campusId);
    if (nodeId && !campus?.nodes.some((node) => node.id === nodeId)) throw new Error('凭据关联的建筑已不可用。');
    const code = credential.kind === 'plain' ? null : credential.code?.trim().toUpperCase() || null;
    if (code && (code.length > 32 || !/^[0-9A-Z. $/+%-]+$/.test(code))) {
      throw new Error('凭据编号超出长度限制或包含不支持的 Code 39 字符。');
    }
    const stops = current.stops.map((stop) => stop.stopId === stopId ? {
      ...stop,
      credential: { ...credential, code, note: credential.note.trim() },
      ...(nodeId ? {
        nodeId,
        placeName: campus!.nodes.find((node) => node.id === nodeId)!.name,
      } : {}),
    } : stop);
    if (stops.every((stop, index) => stop === current.stops[index])) return;
    await persistExecution({ ...current, stops, updatedAt: new Date().toISOString() });
  }), [enqueueV2Mutation, persistExecution]);

  const findStopNotice = useCallback(async (
    execution: ActiveTripExecution,
    stop: TripStopState,
    completed: boolean,
  ) => {
    const notices = (await listInboxNotices()).filter((notice) => notice.code || notice.place);
    const parcelId = stop.stopId.startsWith('parcel-') ? stop.stopId.slice('parcel-'.length) : null;
    const exactNotice = parcelId ? notices.find((notice) => notice.notice_id === parcelId) : null;
    if (exactNotice) return exactNotice;
    const code = stop.credential.code?.trim();
    if (code) {
      const matches = notices.filter((notice) => notice.code?.trim() === code);
      return matches.find((notice) => notice.completed === completed) ?? matches[0] ?? null;
    }
    const campus = campusesV2Ref.current.find((item) => item.id === execution.campusId);
    const node = campus?.nodes.find((item) => item.id === stop.nodeId);
    const names = new Set([stop.placeName, node?.name, ...(node?.aliases ?? [])].filter((item): item is string => Boolean(item)));
    const matches = notices.filter((notice) => notice.place !== null && names.has(notice.place));
    return matches.find((notice) => notice.completed === completed) ?? matches[0] ?? null;
  }, []);

  const advanceTripExecution = useCallback((event: TripExecutionEvent, stopId?: string) => enqueueV2Mutation(async () => {
    const current = tripExecRef.current;
    if (!current) return null;
    const nowIso = new Date().toISOString();
    let result: AdvanceTwoBeatTripResult;
    let undoneStop: TripStopState | null = null;
    if ((typeof event === 'string' ? event : event.type) === 'undo_stop' && stopId) {
      const index = current.stops.findIndex((stop) => stop.stopId === stopId && stop.status === 'cleared');
      if (index < 0) return null;
      const restored = current.stops.map((stop, itemIndex) => {
        if (itemIndex === index) return { ...stop, status: 'handling' as const, actualDoneIso: null };
        if (stop.status === 'handling') return { ...stop, status: 'pending' as const, actualArriveIso: null };
        return { ...stop };
      });
      undoneStop = current.stops[index];
      const { undoSnapshot: _undoSnapshot, ...withoutPreviousUndo } = current as ActiveTripExecution & { undoSnapshot?: ActiveTripExecution };
      result = {
        execution: {
          ...withoutPreviousUndo,
          stops: restored,
          currentStopIndex: index,
          phase: 'handle',
          legStartedAtIso: nowIso,
          updatedAt: nowIso,
          undoSnapshot: withoutPreviousUndo,
        } as AdvanceTwoBeatTripResult['execution'],
        driftExceeded: false,
      };
    } else if ((typeof event === 'string' ? event : event.type) === 'arrive'
      && current.phase === 'travel' && !current.stops[current.currentStopIndex]) {
      result = {
        execution: { ...current, phase: 'finish', updatedAt: nowIso },
        driftExceeded: false,
      };
    } else {
      result = advanceTwoBeatTrip(current, event, nowIso);
    }
    const normalizedType = typeof event === 'string' ? event : event.type;
    const before = current.stops[current.currentStopIndex];
    const after = result.execution.stops[result.execution.currentStopIndex];
    await persistExecution(result.execution);
    if (normalizedType === 'arrive' && before?.status === 'traveling' && after?.actualArriveIso === nowIso) {
      const actualMin = Math.max(0, (Date.parse(nowIso) - Date.parse(current.legStartedAtIso)) / 60_000);
      const campus = campusesV2Ref.current.find((item) => item.id === current.campusId);
      await recordTripSample({
        id: Crypto.randomUUID(), kind: 'travel', campusId: current.campusId, mobilityId: current.mobilityId,
        fromNodeId: current.stops.slice(0, current.currentStopIndex).reverse().find((stop) => stop.status === 'cleared')?.nodeId
          ?? campusNodeIdForPlace(campus, current.snapshot.start),
        toNodeId: before.nodeId, expectedMin: before.estMoveMin, actualMin,
        isIncident: Boolean(current.isIncidentActive), recordedAt: nowIso,
        sessionId: current.tripId, startedAtIso: current.legStartedAtIso, endedAtIso: nowIso,
        completionState: 'complete', measurementSource: 'trip-stop-leg',
      });
    }
    if (normalizedType === 'arrive' && !before && current.phase === 'travel'
      && result.execution.phase === 'finish' && current.plan.arrival !== null) {
      const campus = campusesV2Ref.current.find((item) => item.id === current.campusId);
      const lastCleared = current.stops.slice(0, current.currentStopIndex).reverse().find((stop) => stop.status === 'cleared');
      const fromNodeId = lastCleared?.nodeId ?? campusNodeIdForPlace(campus, current.snapshot.start);
      const toNodeId = campusNodeIdForPlace(campus, current.snapshot.goal);
      const mobility = mobilityProfilesRef.current.find((item) => item.id === current.mobilityId) ?? DEFAULT_MOBILITY_PROFILES[0];
      const finalLegEstimate = campus && fromNodeId && toNodeId
        ? computeShortestPathV2(campus, fromNodeId, toNodeId, mobility)?.minutes
        : undefined;
      const expectedMin = lastCleared
        ? finalLegEstimate ?? Math.max(0, current.plan.arrival - current.snapshot.now)
        : Math.max(0, current.plan.arrival - current.snapshot.now);
      await recordTripSample({
        id: Crypto.randomUUID(), kind: 'travel', campusId: current.campusId, mobilityId: current.mobilityId,
        fromNodeId, toNodeId, expectedMin,
        actualMin: Math.max(0, (Date.parse(nowIso) - Date.parse(current.legStartedAtIso)) / 60_000),
        isIncident: Boolean(current.isIncidentActive), recordedAt: nowIso,
        sessionId: current.tripId, startedAtIso: current.legStartedAtIso, endedAtIso: nowIso,
        completionState: 'complete', measurementSource: 'trip-final-leg',
      });
    }
    if (normalizedType === 'complete_stop' && before?.status === 'handling' && after?.status === 'cleared') {
      const elapsed = Math.max(0, (Date.parse(nowIso) - Date.parse(before.actualArriveIso ?? nowIso)) / 60_000);
      const service = current.snapshot.tasks.find((task) => task.id === before.stopId)?.service ?? before.estHandleMin;
      const expectedQueue = Math.max(0, before.estHandleMin - service);
      const actualMin = Math.max(0, elapsed - expectedQueue - before.queueDeltaMin);
      if (actualMin > 0) await recordTripSample({
        id: Crypto.randomUUID(), kind: 'handle', campusId: current.campusId, mobilityId: null,
        fromNodeId: before.nodeId, toNodeId: before.nodeId,
        expectedMin: service, actualMin,
        isIncident: Boolean(current.isIncidentActive), recordedAt: nowIso,
        sessionId: current.tripId, startedAtIso: before.actualArriveIso ?? nowIso, endedAtIso: nowIso,
        completionState: 'complete', measurementSource: 'stop-service-elapsed',
      });
      const notice = await findStopNotice(current, before, false);
      if (notice) await completeInboxNotice(notice.notice_id);
    }
    if (normalizedType === 'add_queue') {
      const minutes = typeof event === 'string' || event.type !== 'add_queue'
        ? 0 : event.minutes ?? event.value ?? event.queueDeltaMin ?? 0;
      if (minutes > 0 && before) {
        const service = current.snapshot.tasks.find((task) => task.id === before.stopId)?.service ?? before.estHandleMin;
        const estimatedQueue = Math.max(0, before.estHandleMin - service);
        await recordTripSample({
          id: Crypto.randomUUID(), kind: 'queue', campusId: current.campusId, mobilityId: null,
          fromNodeId: before.nodeId, toNodeId: before.nodeId,
          expectedMin: estimatedQueue, actualMin: estimatedQueue + minutes,
          isIncident: Boolean(current.isIncidentActive), recordedAt: nowIso,
          sessionId: current.tripId, startedAtIso: before.actualArriveIso ?? nowIso, endedAtIso: nowIso,
          completionState: 'complete', measurementSource: 'queue-delay-entry',
        });
      }
    }
    if (undoneStop) {
      const notice = await findStopNotice(current, undoneStop, true);
      if (notice) {
        const database = await getDatabase();
        await database.runAsync('UPDATE inbox_notices SET completed=0 WHERE notice_id=?', notice.notice_id);
      }
    }
    return result;
  }), [enqueueV2Mutation, findStopNotice, persistExecution, recordTripSample]);

  const getIncidentRecoveryOptions = useCallback((incidentMinutes: number) => {
    const execution = tripExecRef.current;
    if (!execution) return [];
    const campus = campusesV2Ref.current.find((item) => item.id === execution.campusId);
    if (!campus) return [];
    return buildIncidentRecoveryCandidates(campus, execution, incidentMinutes, mobilityProfilesRef.current, new Date())
      .map(({ option }) => option);
  }, []);

  const markTripIncidentActive = useCallback(() => enqueueV2Mutation(async () => {
    const current = tripExecRef.current;
    if (!current || current.phase === 'finish' || current.phase === 'class') return;
    if (current.isIncidentActive) return;
    await persistExecution({ ...current, isIncidentActive: true, updatedAt: new Date().toISOString() });
  }), [enqueueV2Mutation, persistExecution, recordTripSample]);

  const applyIncidentRecovery = useCallback((option: IncidentRecoveryOption, incidentMinutes: number) => enqueueV2Mutation(async () => {
    const current = tripExecRef.current;
    if (!current) throw new Error('当前没有可复审的进行中行程。');
    const campus = campusesV2Ref.current.find((item) => item.id === current.campusId);
    if (!campus) throw new Error('行程所属校区资料已不可用。');
    const candidates = buildIncidentRecoveryCandidates(campus, current, incidentMinutes, mobilityProfilesRef.current, new Date());
    const selected = candidates.find((candidate) => candidate.option.action === option.action);
    if (!selected?.snapshot || !selected.plan || selected.option.projectedMarginMin === null) {
      throw new Error(selected?.option.detail ?? '该恢复路线未通过复核。');
    }
    const verified = selected.option;
    const profile = selected.mobility;
    const snapshot = selected.snapshot;
    const route = selected.plan;
    const deferred = verified.action === 'defer_optional_to_pool' ? new Set(verified.deferredStopIds ?? []) : new Set<string>();
    const telemetry = getTripTelemetry(campus, profile, current, new Date());
    const previousById = new Map(current.stops.map((stop) => [stop.stopId, stop]));
    const rebuilt = buildActiveTripExecutionFromConfirmed(campus, profile, snapshot, route, {});
    const nextStops = rebuilt.stops.map((stop) => {
      const previous = previousById.get(stop.stopId);
      return previous?.status === 'handling'
        ? { ...stop, status: 'handling' as const, actualArriveIso: previous.actualArriveIso, queueDeltaMin: 0,
          credential: previous.credential }
        : previous?.credential ? { ...stop, credential: previous.credential } : stop;
    });
    const historicalStops = current.stops.filter((stop) => stop.status === 'cleared' || stop.status === 'skipped')
      .filter((stop) => !nextStops.some((next) => next.stopId === stop.stopId))
      .map((stop) => ({ ...stop }));
    const nextStopIds = new Set(nextStops.map((stop) => stop.stopId));
    const stopsToSkip = current.stops
      .filter((stop) => (stop.status === 'pending' || stop.status === 'traveling' || stop.status === 'handling')
        && !nextStopIds.has(stop.stopId))
      .map((stop) => stop.stopId);
    for (const stopId of stopsToSkip) {
      const previous = previousById.get(stopId);
      if (previous && !nextStops.some((stop) => stop.stopId === stopId)
        && !historicalStops.some((stop) => stop.stopId === stopId)) {
        historicalStops.push({ ...previous, status: 'skipped', actualArriveIso: null, actualDoneIso: null });
      }
    }
    const allStops = [...nextStops, ...historicalStops];
    const currentIndex = nextStops.findIndex((stop) => stop.status === 'handling' || stop.status === 'traveling' || stop.status === 'pending');
    const nowIso = new Date().toISOString();
    const nextExecution: ActiveTripExecution = {
      ...rebuilt,
      tripId: current.tripId,
      phase: currentIndex < 0 ? 'travel' : nextStops[currentIndex].status === 'handling' ? 'handle' : 'travel',
      currentStopIndex: currentIndex < 0 ? nextStops.length : currentIndex,
      legStartedAtIso: nowIso,
      snapshot,
      plan: route,
      stops: allStops,
      isIncidentActive: true,
      updatedAt: nowIso,
    };
    if (profile.id !== activeMobilityIdRef.current) {
      await persistPrefsV2({ ...prefsV2Ref.current, activeMobilityId: profile.id });
      setMobilityState(profile.id === 'bike' ? 'bike' : profile.id === 'snow' ? 'snow' : 'walk');
    }
    await persistExecution(nextExecution);
    if (incidentMinutes > 0) {
      await recordTripSample({
        id: Crypto.randomUUID(), kind: 'handle', campusId: current.campusId, mobilityId: current.mobilityId,
        fromNodeId: telemetry.currentNodeId, toNodeId: telemetry.currentNodeId,
        expectedMin: incidentMinutes, actualMin: incidentMinutes, isIncident: true, recordedAt: nowIso,
      });
    }
    for (const stopId of deferred) {
      const task = current.snapshot.tasks.find((item) => item.id === stopId);
      if (!task || task.required) continue;
      const receipt = current.stops.find((stop) => stop.stopId === stopId)?.credential;
      const place = campus.nodes.find((node) => node.id === stopId || node.name === task.place
        || node.aliases.includes(task.place));
      const existing = (await listEvents()).find((event) => event.id === task.id || event.sourceRef === task.id);
      await upsertEvent({
        id: existing?.id ?? task.id,
        title: task.label,
        category: existing?.category ?? 'errand',
        durationMin: task.service,
        priority: existing?.priority ?? 'MID',
        nodeId: place?.id ?? existing?.nodeId ?? null,
        placeName: place?.name ?? task.place,
        deadlineText: existing?.deadlineText ?? null,
        deadlineIso: existing?.deadlineIso ?? null,
        credential: existing?.credential ?? receipt ?? { kind: 'plain', code: null, note: '' },
        completed: false,
        sourceRef: existing?.sourceRef ?? current.tripId,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      });
    }
  }), [enqueueV2Mutation, persistExecution, persistPrefsV2, recordTripSample]);

  const clearTripExecution = useCallback(() => enqueueV2Mutation(async () => {
    await persistExecution(null);
    if (confirmedTrip) {
      const closedTrip = { ...confirmedTrip, closed: true, revision: confirmedTrip.revision + 1 };
      await persistConfirmedTrip(closedTrip, deviceIdRef.current);
      setConfirmedTrip(null);
    }
  }).then(async () => {
    if (confirmedTrip && credentialsRef.current) await syncNow();
  }), [enqueueV2Mutation, persistExecution, confirmedTrip, syncNow]);

  const episodicSampleSummary = useMemo(
    () => summarizeEpisodicSamples(episodicSamples, activeCampusV2Id),
    [episodicSamples, activeCampusV2Id],
  );

  const value = useMemo<AppState>(() => ({
    eventsV2,
    eventsInitialized,
    upsertEventV2,
    deleteEventV2,
    setEventCompletedV2,
    completeFocusSessionV2,
    scheduledBlocks,
    scheduleUndoLog,
    placeBlockInGapV2,
    removeScheduledBlockV2,
    replaceScheduledBlocksForDateV2,
    syncDateBlocksV2,
    commitAutoScheduleV2,
    undoScheduleOpV2,
    refreshScheduleDataV2,
    bumpBlocksForEmergencyV2,
    dayOverrides,
    backupRestoreRevision,
    setDayOverrideV2,
    clearDayOverrideV2,
    reconcileScheduledBlocksForDateV2,
    planEntryMode,
    setPlanEntryMode,
    themeMode,
    setThemeMode: (mode) => {
      setThemeModeState(mode);
      void saveClientState('theme_mode', mode);
      void enqueueV2Mutation(async () => persistPrefsV2({ ...prefsV2Ref.current, theme: mode }));
    },
    prefsV2,
    updatePrefsV2,
    campusesV2,
    activeCampusV2: campusesV2.find((campus) => campus.id === activeCampusV2Id) ?? campusesV2[0],
    selectCampusV2,
    createCampusV2,
    deleteCampusV2,
    saveCampusV2,
    updateActiveCampusV2,
    mobilityProfiles,
    activeMobilityProfile: mobilityProfiles.find((profile) => profile.id === activeMobilityId)
      ?? mobilityProfiles[0],
    selectMobilityProfile,
    upsertMobilityProfileV2,
    deleteMobilityProfileV2,
    restRules,
    updateRestRules,
    l3Memories,
    evolutionProposals,
    resolveEvolutionProposal,
    runEvolutionAnalysis,
    upsertL3MemoryV2,
    removeL3MemoryV2,
    clearL3MemoriesV2,
    offlineReminders,
    syncOfflineRemindersNow,
    liveScheduleSnapshot,
    syncFocusForLive,
    syncLiveScheduleNow,
    courseCatalog,
    saveCourseCatalog,
    addManualCourse,
    removeCourseAt,
    customPhrases,
    addCustomPhrase,
    removeCustomPhrase,
    savePresetPhrase,
    setPresetPhraseDeleted,
    deletePresetPhrase,
    restoreDefaultPhrases,
    episodicSampleCount,
    episodicSamples,
    episodicSampleSummary,
    listEpisodicSamplesV2,
    deleteEpisodicSampleV2,
    clearEpisodicSamplesV2,
    recordEpisodicSampleV2,
    v2Ready,
    v2Error,
    exportPersonalBackupJson,
    importPersonalBackupJson,
    draft,
    standbyOriginNodeId: currentStandbyOriginNodeId,
    setStandbyOriginNodeId,
    activeTripExec,
    startTripExecution,
    advanceTripExecution,
    updateStopCredential,
    getIncidentRecoveryOptions,
    markTripIncidentActive,
    applyIncidentRecovery,
    clearTripExecution,
    activePreset,
    activeCampus: resolveActiveCampus(activeCampusId, customCampuses),
    customCampuses,
    lastAgentTrace,
    setLastAgentTrace,
    selectCampus: (id) => {
      const selected = resolveActiveCampus(id, customCampuses);
      setActiveCampusId(id);
      if (!id.startsWith('custom:')) setActivePresetState(id as CampusPresetId);
      const preset = id.startsWith('custom:') ? null : getCampusPreset(id as CampusPresetId);
      setDraft((current) => ({ ...current, start: selected.defaultStart || selected.places[0] || '', goal: selected.defaultGoal || selected.places.at(-1) || '', tasks: preset?.tasks ?? [], selectedTaskIds: preset?.tasks.map((task) => task.id) ?? [] }));
      void saveClientState('active_campus_id', id);
      if (!id.startsWith('custom:')) void saveClientState('active_preset', id);
      const mappedV2Id = v2CampusIdForLegacy(id);
      if (mappedV2Id && campusesV2Ref.current.some((campus) => campus.id === mappedV2Id)) void selectCampusV2(mappedV2Id);
    },
    saveCustomCampus: (campus) => {
      setCustomCampuses((current) => { const next = [...current.filter((item) => item.id !== campus.id), campus]; void saveClientState('custom_campuses', next); return next; });
    },
    mergeCampusPatch: (patch) => {
      const current = customCampuses.find((campus) => campus.id === activeCampusId);
      if (!current) return;
      const merged = mergeMappedPlacesAndEdges(current, patch);
      setCustomCampuses((items) => { const next = items.map((item) => item.id === merged.id ? merged : item); void saveClientState('custom_campuses', next); return next; });
    },
    upsertCampusPlace: (place) => {
      const current = customCampuses.find((campus) => campus.id === activeCampusId); if (current) { const updated = upsertCustomPlace(current, place); setCustomCampuses((items) => { const next = items.map((item) => item.id === updated.id ? updated : item); void saveClientState('custom_campuses', next); return next; }); }
    },
    upsertCampusEdge: (edge) => {
      const current = customCampuses.find((campus) => campus.id === activeCampusId); if (current) { const updated = upsertCustomEdge(current, edge); setCustomCampuses((items) => { const next = items.map((item) => item.id === updated.id ? updated : item); void saveClientState('custom_campuses', next); return next; }); }
    },
    removeCampusPlace: (name) => {
      const current = customCampuses.find((campus) => campus.id === activeCampusId); if (current) { const updated = removeCustomPlace(current, name); setCustomCampuses((items) => { const next = items.map((item) => item.id === updated.id ? updated : item); void saveClientState('custom_campuses', next); return next; }); }
    },
    updateCampusPeriodSchedule: (schedule) => {
      const current = customCampuses.find((campus) => campus.id === activeCampusId); if (current) { const updated = { ...current, periodSchedule: schedule }; setCustomCampuses((items) => { const next = items.map((item) => item.id === updated.id ? updated : item); void saveClientState('custom_campuses', next); return next; }); }
    },
    importSharedCampus: (json) => { const campus = importCampusShareJson(json); setCustomCampuses((items) => { const next = [...items.filter((item) => item.id !== campus.id), campus]; void saveClientState('custom_campuses', next); return next; }); },
    exportActiveCampusJson: () => { const current = customCampuses.find((campus) => campus.id === activeCampusId); return current ? exportCampusShareJson(current) : null; },
    setActivePreset: (preset) => {
      const selected = getCampusPreset(preset);
      setActivePresetState(preset);
      setActiveCampusId(preset);
      setDraft((current) => ({ ...current, start: selected.defaultStart, goal: selected.defaultGoal, tasks: selected.tasks, selectedTaskIds: selected.tasks.map((task) => task.id) }));
      void saveClientState('active_preset', preset);
      void saveClientState('active_campus_id', preset);
      const mappedV2Id = v2CampusIdForLegacy(preset);
      if (mappedV2Id && campusesV2Ref.current.some((campus) => campus.id === mappedV2Id)) void selectCampusV2(mappedV2Id);
    },
    mobility,
    setMobility: (mode) => {
      setMobilityState(mode);
      void saveClientState('mobility_mode', mode);
      if (mobilityProfilesRef.current.some((profile) => profile.id === mode)) void selectMobilityProfile(mode);
    },
    prefillDraft,
    setPrefillDraft,
    updateDraft: (updates) => {
      if (Object.hasOwn(updates, 'buffer')) profileDirtyRef.current = true;
      if (Object.hasOwn(updates, 'tasks')) tasksDirtyRef.current = true;
      setDraft((current) => ({ ...current, ...updates }));
    },
    updateSchedule: (updates) => {
      scheduleDirtyRef.current = true;
      setDraft((current) => ({ ...current, ...updates }));
    },
    addTask: (task) => {
      tasksDirtyRef.current = true;
      setDraft((current) => ({
        ...current,
        tasks: [...current.tasks, task],
        selectedTaskIds: [...current.selectedTaskIds, task.id],
      }));
    },
    confirmedTrip,
    pendingTripReview,
    confirmTripRouteReview: async () => {
      const pending = pendingTripReview;
      if (!pending) return;
      if (!pending.review || pending.review.auditIssues.length > 0
          || pending.review.plan.status !== 'ok') {
        throw new Error(pending.error ?? pending.review?.auditIssues[0]
          ?? pending.review?.plan.reason ?? '新路线尚未通过复核。');
      }
      const eventSnapshot = {
        event_uuid: Crypto.randomUUID(),
        trip_id: pending.entityId,
        at: new Date().toISOString(),
        role: '行程管家',
        event: '冲突解决',
        detail: { revision: pending.snapshot.revision, result: pending.review.plan },
      };
      await persistConfirmedTripRouteReview(
        deviceIdRef.current || await getLocalDeviceId(),
        pending.entityId,
        pending.snapshot,
        eventSnapshot,
      );
      await refreshLocalState();
      await refreshConflicts();
      if (credentialsRef.current) await syncNow();
    },
    confirmTrip: (snapshot, plan) => {
      if (pendingReviewRef.current) return;
      const trip: ConfirmedTrip = {
        id: Crypto.randomUUID().replaceAll('-', ''),
        snapshot,
        plan,
        confirmedAt: new Date().toISOString(),
        completedTaskIds: [],
        date: new Date().toISOString().slice(0, 10),
        revision: 0,
        closed: false,
        allTasks: snapshot.tasks,
        sources: {
          schedule: '手机端确认',
          tasks: Object.fromEntries(snapshot.tasks.map((task) => [task.id, '手机端确认'])),
        },
      };
      const execution = buildConfirmedExecutionSync(trip);
      tripExecRef.current = execution;
      setActiveTripExec(execution);
      setConfirmedTrip(trip);
      void enqueueV2Mutation(async () => saveActiveTripExecution(execution))
        .then(() => buildConfirmedExecution(trip))
        .then((hydrated) => enqueueV2Mutation(async () => {
          const current = tripExecRef.current;
          if (!current || current.tripId !== execution.tripId) return;
          const credentialsById = new Map(hydrated.stops.map((stop) => [stop.stopId, stop.credential]));
          const nextStops = current.stops.map((stop) => credentialsById.has(stop.stopId)
            ? { ...stop, credential: credentialsById.get(stop.stopId)! }
            : stop);
          if (nextStops.some((stop, index) => stop !== current.stops[index])) {
            await persistExecution({ ...current, stops: nextStops, updatedAt: new Date().toISOString() });
          }
        }))
        .catch((error) => setSyncError(error instanceof Error ? error.message : '行程执行状态未能保存。'));
    },
    updateConfirmedTripRoute: (snapshot, nextPlan) => setConfirmedTrip((current) => current ? {
      ...current,
      snapshot,
      plan: nextPlan,
      allTasks: current.allTasks.map((task) => snapshot.tasks.find((candidate) => candidate.id === task.id) ?? task),
      revision: current.revision + 1,
    } : current),
    addQueueDelay: (taskId, minutes) => {
      const execution = tripExecRef.current;
      if (execution?.stops[execution.currentStopIndex]?.stopId === taskId && execution.phase === 'handle') {
        void advanceTripExecution({ type: 'add_queue', minutes });
      }
      setConfirmedTrip((current) => {
      if (!current || ![10, 15, 20].includes(minutes)) return current;
      const snapshot = { ...current.snapshot, tasks: current.snapshot.tasks.map((task) => task.id === taskId ? { ...task, queue: task.queue + minutes } : task) };
      const nextPlan = plan(snapshot);
      const issues = audit(snapshot, nextPlan);
      if (nextPlan.status !== 'ok' || issues.length > 0) return current;
      setLastAgentTrace(buildRouteAgentTrace([
        { tier: '02', roleCode: 'PLANNER', roleName: '路线规划师', engine: 'deterministic', status: 'ok', summary: `排队增加 ${minutes} 分钟后已重新规划。`, detail: nextPlan.reason },
        { tier: '03', roleCode: 'AUDITOR', roleName: '独立审计员', engine: 'deterministic', status: 'ok', summary: '调整后的路线通过独立审计。', detail: '已复核到达时限、路线连接与待办约束。' },
      ]));
      return {
        ...current,
        snapshot,
        plan: nextPlan,
        allTasks: current.allTasks.map((task) => snapshot.tasks.find((candidate) => candidate.id === task.id) ?? task),
        revision: current.revision + 1,
      };
      });
    },
    clearTrip: () => { void clearTripExecution().catch(() => undefined); },
    completeStop: (taskId) => {
      const execution = tripExecRef.current;
      const stop = execution?.stops[execution.currentStopIndex];
      if (stop?.stopId === taskId && execution?.phase === 'handle') void advanceTripExecution('complete_stop');
      setConfirmedTrip((current) => current ? {
        ...current,
        revision: current.revision + 1,
        completedTaskIds: current.completedTaskIds.includes(taskId)
          ? current.completedTaskIds
          : [...current.completedTaskIds, taskId],
      } : current);
    },
    syncStatus,
    syncError,
    conflictCount,
    syncNow,
    pair,
    unpair,
    refreshConflicts,
    listConflictsV2,
    resolveConflict,
    resolveConflictV2,
    refreshLocalState,
    refreshV2BusinessState,
  }), [eventsV2, eventsInitialized, upsertEventV2, deleteEventV2, setEventCompletedV2, completeFocusSessionV2, scheduledBlocks, scheduleUndoLog,
    placeBlockInGapV2, removeScheduledBlockV2, replaceScheduledBlocksForDateV2, syncDateBlocksV2, commitAutoScheduleV2, undoScheduleOpV2, refreshScheduleDataV2, bumpBlocksForEmergencyV2,
    dayOverrides, backupRestoreRevision, setDayOverrideV2, clearDayOverrideV2, reconcileScheduledBlocksForDateV2,
    planEntryMode, setPlanEntryMode, themeMode, prefsV2, campusesV2, activeCampusV2Id, mobilityProfiles, activeMobilityId,
    restRules, l3Memories, evolutionProposals, courseCatalog, customPhrases, episodicSampleCount, episodicSamples, episodicSampleSummary, recordEpisodicSampleV2,
    listEpisodicSamplesV2, deleteEpisodicSampleV2, clearEpisodicSamplesV2,
    v2Ready, v2Error, updatePrefsV2, selectCampusV2, createCampusV2, deleteCampusV2, saveCampusV2, updateActiveCampusV2,
    selectMobilityProfile, upsertMobilityProfileV2, deleteMobilityProfileV2, updateRestRules,
    resolveEvolutionProposal, runEvolutionAnalysis, upsertL3MemoryV2, removeL3MemoryV2, clearL3MemoriesV2,
    offlineReminders, syncOfflineRemindersNow, liveScheduleSnapshot, syncFocusForLive, syncLiveScheduleNow,
    saveCourseCatalog, addManualCourse, removeCourseAt, addCustomPhrase,
    removeCustomPhrase, savePresetPhrase, setPresetPhraseDeleted, deletePresetPhrase, restoreDefaultPhrases,
    exportPersonalBackupJson, importPersonalBackupJson, enqueueV2Mutation,
    persistPrefsV2, draft, activePreset, activeCampusId, customCampuses, lastAgentTrace, mobility,
    prefillDraft, confirmedTrip, pendingTripReview, syncStatus, syncError, conflictCount, syncNow,
    pair, unpair, refreshConflicts, listConflictsV2, resolveConflict, resolveConflictV2, refreshLocalState, refreshV2BusinessState, currentStandbyOriginNodeId,
    setStandbyOriginNodeId, activeTripExec, startTripExecution, advanceTripExecution, updateStopCredential,
    getIncidentRecoveryOptions, markTripIncidentActive, applyIncidentRecovery, clearTripExecution, buildConfirmedExecution,
    buildConfirmedExecutionSync, enqueueV2Mutation, persistExecution]);

  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
}

async function persistConfirmedTrip(trip: ConfirmedTrip, deviceId: string): Promise<void> {
  if (!deviceId) return;
  const snapshot = {
    trip_id: trip.id,
    date: trip.date,
    start: trip.snapshot.start,
    now: trip.snapshot.now,
    goal: trip.snapshot.goal,
    deadline: trip.snapshot.deadline,
    class_time: trip.snapshot.class_time ?? trip.snapshot.deadline,
    buffer: trip.snapshot.buffer ?? 0,
    edges: trip.snapshot.edges,
    base_edges: trip.snapshot.base_edges,
    all_tasks: trip.allTasks,
    done: trip.completedTaskIds,
    closed: trip.closed,
    revision: trip.revision,
    sources: trip.sources,
  };
  const tripChange = await saveLocalEntity(deviceId, 'trip', trip.id, snapshot);
  if (!tripChange) return;
  {
    const eventId = Crypto.randomUUID();
    const eventName = trip.revision === 0 ? '交付' : trip.closed ? '关闭' : '进度更新';
    await saveLocalEntity(deviceId, 'trip_event', eventId, {
      event_uuid: eventId,
      trip_id: trip.id,
      at: new Date().toISOString(),
      role: '行程管家',
      event: eventName,
      detail: { revision: trip.revision, result: trip.revision === 0 ? trip.plan : undefined,
        done: trip.completedTaskIds, closed: trip.closed },
    });
  }
}

function taskFromEntity(entity: SyncEntity): CampusTask | null {
  const value = entity.snapshot;
  if (!value || typeof value.id !== 'string' || typeof value.label !== 'string'
      || typeof value.place !== 'string' || typeof value.service !== 'number') return null;
  return {
    id: value.id,
    label: value.label,
    place: value.place,
    service: value.service,
    opens: typeof value.opens === 'number' ? value.opens : 0,
    closes: typeof value.closes === 'number' ? value.closes : 1440,
    queue: typeof value.queue === 'number' ? value.queue : 0,
    priority: typeof value.priority === 'number' ? value.priority : 1,
    required: Boolean(value.required),
    kind: 'learning',
  };
}

function tripFromEntity(entity: SyncEntity): ConfirmedTrip | null {
  const value = entity.snapshot;
  if (!value || typeof value.trip_id !== 'string' || typeof value.start !== 'string'
      || typeof value.goal !== 'string' || typeof value.now !== 'number'
      || typeof value.deadline !== 'number' || !Array.isArray(value.edges)
      || !Array.isArray(value.all_tasks)) return null;
  const tasks = value.all_tasks.filter((item): item is CampusTask => Boolean(item)
    && typeof item === 'object' && typeof (item as CampusTask).id === 'string');
  if (tasks.length !== value.all_tasks.length) return null;
  const completedTaskIds = Array.isArray(value.done)
    ? value.done.filter((item): item is string => typeof item === 'string')
    : [];
  const snapshot: CampusSnapshot = {
    start: value.start,
    goal: value.goal,
    now: value.now,
    deadline: value.deadline,
    class_time: typeof value.class_time === 'number' ? value.class_time : value.deadline,
    buffer: typeof value.buffer === 'number' ? value.buffer : 0,
    edges: value.edges as CampusSnapshot['edges'],
    base_edges: Array.isArray(value.base_edges) ? value.base_edges as CampusSnapshot['edges'] : undefined,
    tasks: tasks.filter((task) => !completedTaskIds.includes(task.id)),
  };
  const result = plan(snapshot);
  if (result.status !== 'ok' || audit(snapshot, result).length) return null;
  return {
    id: value.trip_id,
    date: typeof value.date === 'string' ? value.date : new Date().toISOString().slice(0, 10),
    snapshot,
    plan: result,
    confirmedAt: new Date().toISOString(),
    completedTaskIds,
    revision: typeof value.revision === 'number' ? value.revision : entity.revision,
    closed: Boolean(value.closed),
    allTasks: tasks,
    sources: value.sources && typeof value.sources === 'object'
      ? value.sources as Record<string, unknown>
      : {},
  };
}

function draftFromSchedule(
  snapshot: Record<string, unknown> | null,
  current: ArrangementDraft,
): Partial<ArrangementDraft> {
  if (!snapshot) return {};
  return {
    ...(typeof snapshot.time === 'number' ? { classTime: `${String(Math.floor(snapshot.time / 60)).padStart(2, '0')}:${String(snapshot.time % 60).padStart(2, '0')}` } : {}),
    ...(typeof snapshot.place === 'string' ? { goal: snapshot.place } : {}),
    ...(Array.isArray(snapshot.weekdays) ? { scheduleDays: snapshot.weekdays as number[] } : {}),
    ...(typeof snapshot.valid_from === 'string' ? { scheduleValidFrom: snapshot.valid_from } : {}),
    ...(typeof snapshot.valid_to === 'string' ? { scheduleValidTo: snapshot.valid_to } : {}),
  };
}

export function useAppState(): AppState {
  const state = useContext(AppStateContext);
  if (!state) throw new Error('AppStateProvider is missing.');
  return state;
}

export function useThemeTokens(): ThemeTokens {
  return themes[useAppState().themeMode];
}

export function createSnapshot(draft: ArrangementDraft, presetId: CampusPresetId | ResolvedCampus = 'default_demo', mobility: MobilityMode = 'walk'): CampusSnapshot | null {
  const startMinute = parseClock(draft.now);
  const classMinute = parseClock(draft.classTime);
  if (startMinute === null || classMinute === null) return null;
  const selected = new Set(draft.selectedTaskIds);
  const campus = typeof presetId === 'string' ? getCampusPreset(presetId) : presetId;
  return {
    start: draft.start,
    goal: draft.goal,
    now: startMinute,
    class_time: classMinute,
    buffer: draft.buffer,
    deadline: Math.max(0, classMinute - draft.buffer),
    edges: applyMobilityEdges(campus.edges, mobility),
    base_edges: campus.edges,
    tasks: draft.tasks.filter((task) => selected.has(task.id)),
  };
}

