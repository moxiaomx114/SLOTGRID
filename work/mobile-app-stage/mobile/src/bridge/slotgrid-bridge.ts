/**
 * 《时隙协议 SLOTGRID》离线 WebView ↔ React Native 强类型双向桥接契约与分发器
 *
 * 规则：
 * 1. 纯 TypeScript 零 RN/Expo 运行时依赖，保证 Node 单测可直接运行；
 * 2. 严格拦截任何明文 apiKey 泄露到 WebView，仅向前端暴露 { baseUrl, model, hasApiKey }；
 * 3. 所有异常统一捕获并封装为结构化 rpc-result，防止前端 Promise 永久挂起。
 */

import { addBuildingToCampus, presetDimensions, toggleEdgeBetweenNodes } from '../domain/campus-v2.ts';
import type {
  AppPrefsV2,
  BuildingKind,
  CampusEdgeV2,
  CampusNodeV2,
  CampusProfileV2,
  CustomPhrase,
  DayOverride,
  EpisodicSampleSummary,
  EvolutionProposal,
  L3AtomicMemory,
  MobilityProfile,
  RestRules,
  ScheduledBlock,
  ScheduleUndoEntry,
  SyncV2AuthorizationState,
  SyncV2DeviceAppliedRevision,
  UnifiedEvent,
} from '../domain/contracts.ts';
import { summarizeL3Budget, type L3BudgetSummary } from '../domain/evolution-v2.ts';
import type { MappedCampusGraph } from '../domain/multi-agent-dispatch.ts';
import { DEFAULT_MODEL } from '../domain/openai-compatible.ts';
import type { OfflineReminder } from '../domain/reminders-v2.ts';
import type { ScheduleCourse } from '../domain/schedule-intelligence.ts';
import { parseClock } from '../domain/time.ts';

export function areJsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== typeof right) return false;
  if (typeof left !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => areJsonValuesEqual(item, right[index]));
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keysA = Object.keys(a).filter((key) => a[key] !== undefined);
  const keysB = Object.keys(b).filter((key) => b[key] !== undefined);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && b[key] !== undefined && areJsonValuesEqual(a[key], b[key]));
}

function resolveSnapshotCoordinate(
  incoming: unknown,
  existing: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof incoming === 'number' && Number.isFinite(incoming)) {
    if (existing !== undefined && incoming === existing) return existing;
    return Math.min(max, Math.max(min, Math.round(incoming)));
  }
  return existing !== undefined && Number.isFinite(existing) ? existing : fallback;
}

export function mergeCampusSnapshotIntoExisting(
  existing: CampusProfileV2,
  rawCampus: Record<string, unknown>,
  closedEdges: unknown,
  options: { requirePeriodSave?: boolean; nowIso?: string } = {},
): { campus: CampusProfileV2; changed: boolean } {
  const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);
  const rawNodes = Array.isArray(rawCampus.nodes) ? rawCampus.nodes.filter(isPlainRecord) : [];
  const rawEdges = Array.isArray(rawCampus.edges) ? rawCampus.edges.filter(isPlainRecord) : [];
  const existingNodesById = new Map(existing.nodes.map((node) => [node.id, node]));
  const existingEdgesById = new Map(existing.edges.map((edge) => [edge.id, edge]));

  const validNodes: CampusNodeV2[] = rawNodes.map((node, index) => {
    const id = str(node.id, `node-${index + 1}`);
    const prev = existingNodesById.get(id);
    const kind = (['teaching', 'dorm', 'library', 'canteen', 'depot'].includes(str(node.kind))
      ? str(node.kind)
      : 'teaching') as CampusNodeV2['kind'];
    const defaultPrefix = ({ teaching: 'ED', dorm: 'DM', library: 'LB', canteen: 'FD', depot: 'PK' } as Record<string, string>)[kind] || 'ED';
    const queueBuckets = isPlainRecord(node.queueBuckets)
      ? (node.queueBuckets as CampusNodeV2['queueBuckets'])
      : prev?.queueBuckets;
    const modelSpec = isPlainRecord(node.modelSpec)
      ? (node.modelSpec as CampusNodeV2['modelSpec'])
      : prev?.modelSpec;
    const visualStyle = isPlainRecord(node.visualStyle)
      ? (node.visualStyle as CampusNodeV2['visualStyle'])
      : prev?.visualStyle;
    return {
      id,
      name: str(node.name, '未命名建筑'),
      code: str(node.code, `${defaultPrefix}-01`),
      kind,
      x: resolveSnapshotCoordinate(node.x, prev?.x, 24, 376, 120),
      y: resolveSnapshotCoordinate(node.y, prev?.y, 24, 196, 110),
      w: resolveSnapshotCoordinate(node.w, prev?.w, 8, 32, 20),
      d: resolveSnapshotCoordinate(node.d, prev?.d, 7, 23, 14),
      h: resolveSnapshotCoordinate(node.h, prev?.h, 7, 38, 22),
      open: str(node.open, '全天可达'),
      peakQueue: str(node.peakQueue, '暂无记录'),
      ...(queueBuckets ? { queueBuckets } : {}),
      ...(modelSpec ? { modelSpec } : {}),
      ...(visualStyle ? { visualStyle } : {}),
      aliases: Array.isArray(node.aliases) ? node.aliases.filter((a): a is string => typeof a === 'string') : [],
    };
  });

  const nodeSet = new Set(validNodes.map((n) => n.id));
  const closedSet = new Set(
    Array.isArray(closedEdges) ? closedEdges.filter((id): id is string => typeof id === 'string') : [],
  );
  const validEdges: CampusEdgeV2[] = rawEdges
    .filter((edge) => nodeSet.has(str(edge.from)) && nodeSet.has(str(edge.to)) && str(edge.from) !== str(edge.to))
    .map((edge) => {
      const normalized = normalizeSnapshotCampusEdge(edge);
      const withClosed = closedSet.has(normalized.id) ? { ...normalized, attr: 'blocked' as const } : normalized;
      const prev = existingEdgesById.get(withClosed.id);
      if (
        prev
        && prev.bikeMin === undefined
        && withClosed.bikeMin !== undefined
        && withClosed.walkMin === prev.walkMin
        && Boolean(withClosed.manualWalk) === Boolean(prev.manualWalk)
        && withClosed.attr === prev.attr
        && withClosed.from === prev.from
        && withClosed.to === prev.to
        && withClosed.label === prev.label
      ) {
        const { bikeMin: _synthetic, ...withoutSyntheticBike } = withClosed;
        return withoutSyntheticBike;
      }
      return withClosed;
    });

  const requestedStart = str(rawCampus.origin, str(rawCampus.defaultStartNodeId, existing.defaultStartNodeId));
  const requestedGoal = str(rawCampus.defaultGoalNodeId, str(rawCampus.destination, existing.defaultGoalNodeId));
  const defaultStart = nodeSet.has(requestedStart) ? requestedStart : '';
  const defaultGoal = nodeSet.has(requestedGoal)
    ? requestedGoal
    : validNodes.find((n) => n.kind === 'teaching')?.id ?? validNodes[0].id;

  const rawPeriodSchedule = isPlainRecord(rawCampus.periodSchedule) ? rawCampus.periodSchedule : null;
  const incomingPeriods = Array.isArray(rawPeriodSchedule?.periods)
    ? rawPeriodSchedule.periods
      .filter(isPlainRecord)
      .filter((period) => parseClock(str(period.startTime)) !== null
        && parseClock(str(period.endTime)) !== null
        && parseClock(str(period.endTime))! > parseClock(str(period.startTime))!)
      .map((period) => ({ startTime: str(period.startTime), endTime: str(period.endTime) }))
    : [];
  const incomingCounts = ['morningCount', 'afternoonCount', 'eveningCount'] as const;
  const validIncomingPeriods = incomingPeriods.length === (Array.isArray(rawPeriodSchedule?.periods) ? rawPeriodSchedule.periods.length : 0)
    && incomingPeriods.every((period, index) => index === 0
      || parseClock(period.startTime)! >= parseClock(incomingPeriods[index - 1].endTime)!);
  if (options.requirePeriodSave && (!validIncomingPeriods || !incomingPeriods.length)) {
    throw new Error('逐节时间须有效、递增且互不重叠。');
  }
  const periodSchedule = rawPeriodSchedule
    ? {
      id: str(rawPeriodSchedule.id, existing.periodSchedule.id),
      name: str(rawPeriodSchedule.name, existing.periodSchedule.name),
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
    && parseClock(str(rawPeriodConfig.afternoonStart)) !== null
    && parseClock(str(rawPeriodConfig.eveningStart)) !== null
    && rawPeriodConfig.detectedFromSource === true
    ? {
      periodCount: Number(rawPeriodConfig.periodCount),
      afternoonStart: str(rawPeriodConfig.afternoonStart),
      eveningStart: str(rawPeriodConfig.eveningStart),
      detectedFromSource: true,
    }
    : existing.periodConfig;

  const visualStyle = isPlainRecord(rawCampus.visualStyle)
    ? (rawCampus.visualStyle as CampusProfileV2['visualStyle'])
    : existing.visualStyle;
  const buildingPresets = Array.isArray(rawCampus.buildingPresets)
    ? rawCampus.buildingPresets.filter(isPlainRecord)
    : existing.buildingPresets;

  const updatedCampus: CampusProfileV2 = {
    id: existing.id,
    school: str(rawCampus.school, existing.school),
    name: str(rawCampus.name, existing.name),
    short: str(rawCampus.short, existing.short),
    defaultStartNodeId: defaultStart,
    defaultGoalNodeId: defaultGoal,
    nodes: validNodes,
    edges: validEdges,
    periodSchedule,
    ...(periodConfig ? { periodConfig } : {}),
    ...(visualStyle ? { visualStyle } : {}),
    ...(Array.isArray(buildingPresets) ? { buildingPresets } : {}),
    builtin: existing.builtin,
    updatedAt: options.nowIso ?? new Date().toISOString(),
  };

  const changed = updatedCampus.school !== existing.school
    || updatedCampus.name !== existing.name
    || updatedCampus.short !== existing.short
    || updatedCampus.defaultStartNodeId !== existing.defaultStartNodeId
    || updatedCampus.defaultGoalNodeId !== existing.defaultGoalNodeId
    || !areJsonValuesEqual(updatedCampus.nodes, existing.nodes)
    || !areJsonValuesEqual(updatedCampus.edges, existing.edges)
    || !areJsonValuesEqual(updatedCampus.periodSchedule, existing.periodSchedule)
    || !areJsonValuesEqual(updatedCampus.periodConfig, existing.periodConfig)
    || !areJsonValuesEqual(updatedCampus.visualStyle, existing.visualStyle)
    || !areJsonValuesEqual(updatedCampus.buildingPresets, existing.buildingPresets);

  return { campus: updatedCampus, changed };
}

export function normalizeSnapshotCampusEdge(edge: Record<string, unknown>): CampusEdgeV2 {
  const str = (value: unknown, fallback = '') => typeof value === 'string' ? value : fallback;
  const attr = edge.attr === 'stairs' ? 'stairs' : 'normal';
  const closed = edge.closed === true || edge.attr === 'blocked';
  if (typeof edge.id === 'string' && typeof edge.from === 'string' && typeof edge.to === 'string'
      && typeof edge.label === 'string' && Number.isFinite(Number(edge.walkMin))
      && Number(edge.walkMin) > 0 && (edge.attr === 'stairs' || edge.attr === 'normal')) {
    return {
      id: edge.id,
      from: edge.from,
      to: edge.to,
      walkMin: Number(edge.walkMin),
      ...(typeof edge.bikeMin === 'number' && Number.isFinite(edge.bikeMin) && edge.bikeMin >= 0 ? { bikeMin: edge.bikeMin } : {}),
      attr,
      ...(closed ? { closed: true } : {}),
      label: edge.label,
      ...(typeof edge.manualWalk === 'boolean' ? { manualWalk: edge.manualWalk } : {}),
    };
  }
  const walkMin = Number(edge.walkMin);
  const bikeMin = Number(edge.bikeMin);
  return {
    id: str(edge.id, 'edge-' + Math.random().toString(36).slice(2, 7)),
    from: str(edge.from),
    to: str(edge.to),
    walkMin: Number.isFinite(walkMin) && walkMin > 0 ? walkMin : 5,
    ...(edge.bikeMin != null && Number.isFinite(bikeMin) && bikeMin >= 0 ? { bikeMin } : {}),
    attr,
    label: str(edge.label, '校园道路'),
    ...(typeof edge.manualWalk === 'boolean' ? { manualWalk: edge.manualWalk } : {}),
    ...(closed ? { closed: true } : {}),
  };
}

export const SLOTGRID_BRIDGE_METHODS = [
  'bootstrap',
  'syncUiSnapshot',
  'haptic',
  'setTheme',
  'requestNotifications',
  'openSystemSettings',
  'syncReminders',
  'getLiveReminderStatus',
  'setLiveReminderConfig',
  'openOverlayPermission',
  'openPromotedSettings',
  'syncFocusForLive',
  'pickScheduleFile',
  'reparseScheduleFile',
  'importScheduleText',
  'parsePeriodScheduleText',
  'saveCourseCatalog',
  'commitScheduleImport',
  'commitCampusMap',
  'upsertDayOverride',
  'clearDayOverride',
  'importBackupJson',
  'createCampus',
  'selectCampus',
  'deleteCampus',
  'upsertMobilityProfile',
  'deleteMobilityProfile',
  'selectMobilityProfile',
  'upsertEvent',
  'setEventCompleted',
  'completeFocusSession',
  'deleteEvent',
  'generateCampusWithAi',
  'estimateEvent',
  'autoSchedule',
  'commitAutoSchedule',
  'undoScheduleOp',
  'reviewSchedule',
  'dispatchAgentCommand',
  'createManualHabit',
  'setHabitRuleStatus',
  'confirmAgentDispatch',
  'cancelAgentDispatch',
  'undoLastPlanBatch',
  'setTodayHabitStatus',
  'syncDateBlocks',
  'readDateBlocks',
  'negotiateLazy',
  'commitNegotiation',
  'recordSample',
  'getSampleSummary',
  'listEpisodicSamples',
  'deleteEpisodicSample',
  'clearEpisodicSamples',
  'saveLlmConfig',
  'testLlmConnection',
  'clearLlmKey',
  'upsertL3Memory',
  'removeL3Memory',
  'clearL3Memories',
  'runEvolutionAnalysis',
  'resolveProposal',
  'exportCampusShare',
  'exportPersonalBackup',
  'pickAndRestoreBackup',
  'openNativeRoute',
  'syncLanNow',
  'setLanSyncConfig',
  'pairLanPayload',
  'unpairLan',
  'resetLocalDemo',
  'setPresetPhraseDeleted',
  'restoreDefaultPhrases',
  'listPresetPhrases',
  'savePresetPhrase',
  'deletePresetPhrase',
  'listV2Conflicts',
  'listRunSummaries',
  'listRunsV2',
  'getRunV2',
  'patchRunV2',
  'resolveConflictV2',
  'previewNaturalPlanCommand',
  'applyNaturalPlanCommand',
  'previewCycleMultiDay',
  'applyCycleMultiDay',
  'authorizeSyncV2',
  'listSyncHistoryV2',
  'rollbackSyncHistoryV2',
] as const;

export type SlotgridBridgeMethod = (typeof SLOTGRID_BRIDGE_METHODS)[number];

export type BridgeRequest = {
  kind: 'rpc';
  id: string;
  method: SlotgridBridgeMethod;
  params: Record<string, unknown>;
};

export type BridgeResponse =
  | { kind: 'rpc-result'; id: string; ok: true; data: unknown }
  | { kind: 'rpc-result'; id: string; ok: false; error: string };

export type BridgePushEvent = {
  kind: 'event';
  name: 'state-sync' | 'safe-area' | 'native-back' | 'live-schedule-action' | 'agent-stage';
  payload?: unknown;
};

export type BridgeLlmStatus = {
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
};

export type BridgeSyncStatus = {
  status: string;
  error: string | null;
  conflictCount: number;
};

export type BridgeBootstrapInput = {
  appVersion: string;
  platform: 'android' | 'ios' | 'web';
  safeArea: { top: number; bottom: number };
  prefs: AppPrefsV2;
  restRules: RestRules;
  campuses: CampusProfileV2[];
  mobilityProfiles: MobilityProfile[];
  courseCatalog: ScheduleCourse[];
  dayOverrides: DayOverride[];
  events: UnifiedEvent[];
  eventsInitialized?: boolean;
  scheduledBlocks: ScheduledBlock[];
  todayHabits?: unknown[];
  habitRules?: unknown[];
  lastUndoEntry?: ScheduleUndoEntry | null;
  l3Memories: L3AtomicMemory[];
  evolutionProposals: EvolutionProposal[];
  episodicSampleCount: number;
  sampleSummary?: EpisodicSampleSummary | null;
  customPhrases: CustomPhrase[];
  planPresets?: Array<CustomPhrase & { deleted: boolean }>;
  deletedBuiltinPhrases?: { suggest: string[]; incident: string[] };
  v2Conflicts?: unknown[];
  runSummaries?: unknown[];
  syncAuthorization?: SyncV2AuthorizationState;
  deviceAppliedRevisions?: SyncV2DeviceAppliedRevision[];
  policyVersions?: unknown[];
  offlineReminders: OfflineReminder[];
  llm: Record<string, unknown>;
  sync: BridgeSyncStatus;
  uiSnapshot: Record<string, unknown> | null;
};

export type BridgeBootstrapPayload = Omit<BridgeBootstrapInput, 'llm'> & {
  llm: BridgeLlmStatus;
  l3Budget: L3BudgetSummary;
};

export type SlotgridBridgeHandlers = Record<
  SlotgridBridgeMethod,
  (params: Record<string, unknown>) => Promise<unknown> | unknown
>;

const ALLOWED_METHODS = new Set<string>(SLOTGRID_BRIDGE_METHODS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function sanitizeLlmStatus(raw: unknown): BridgeLlmStatus {
  if (!isPlainRecord(raw)) {
    return {
      baseUrl: 'https://api.deepseek.com/chat/completions',
      model: DEFAULT_MODEL,
      hasApiKey: false,
    };
  }
  const baseUrl = typeof raw.baseUrl === 'string' && raw.baseUrl.trim()
    ? raw.baseUrl.trim()
    : 'https://api.deepseek.com/chat/completions';
  const model = typeof raw.model === 'string' && raw.model.trim()
    ? raw.model.trim()
    : DEFAULT_MODEL;
  const hasApiKey = Boolean(raw.hasApiKey);
  return { baseUrl, model, hasApiKey };
}

export function serializeBridgeState(input: BridgeBootstrapInput): BridgeBootstrapPayload {
  return {
    appVersion: input.appVersion,
    platform: input.platform,
    safeArea: {
      top: Number.isFinite(input.safeArea.top) ? Math.max(0, Math.round(input.safeArea.top)) : 0,
      bottom: Number.isFinite(input.safeArea.bottom) ? Math.max(0, Math.round(input.safeArea.bottom)) : 0,
    },
    prefs: { ...input.prefs },
    restRules: { ...input.restRules },
    campuses: input.campuses,
    mobilityProfiles: input.mobilityProfiles,
    courseCatalog: input.courseCatalog,
    dayOverrides: input.dayOverrides,
    events: input.events,
    eventsInitialized: Boolean(input.eventsInitialized ?? input.events.length > 0),
    scheduledBlocks: input.scheduledBlocks,
    todayHabits: input.todayHabits ?? [],
    lastUndoEntry: input.lastUndoEntry ?? null,
    l3Memories: input.l3Memories,
    l3Budget: summarizeL3Budget(input.l3Memories),
    evolutionProposals: input.evolutionProposals,
    episodicSampleCount: Math.max(0, Math.trunc(input.episodicSampleCount || 0)),
    sampleSummary: input.sampleSummary ?? null,
    customPhrases: input.customPhrases,
    planPresets: input.planPresets ?? [],
    deletedBuiltinPhrases: input.deletedBuiltinPhrases ?? { suggest: [], incident: [] },
    v2Conflicts: input.v2Conflicts ?? [],
    runSummaries: input.runSummaries ?? [],
    syncAuthorization: input.syncAuthorization,
    deviceAppliedRevisions: input.deviceAppliedRevisions ?? [],
    policyVersions: input.policyVersions ?? [],
    offlineReminders: input.offlineReminders,
    llm: sanitizeLlmStatus(input.llm),
    sync: {
      status: input.sync.status,
      error: input.sync.error,
      conflictCount: Math.max(0, Math.trunc(input.sync.conflictCount || 0)),
    },
    uiSnapshot: isPlainRecord(input.uiSnapshot) ? input.uiSnapshot : null,
  };
}

export function parseBridgeRequest(raw: string): BridgeRequest | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  if (parsed.kind !== 'rpc') return null;
  if (typeof parsed.id !== 'string' || !parsed.id.trim()) return null;
  if (typeof parsed.method !== 'string' || !ALLOWED_METHODS.has(parsed.method)) return null;
  const params = isPlainRecord(parsed.params) ? parsed.params : {};
  return {
    kind: 'rpc',
    id: parsed.id,
    method: parsed.method as SlotgridBridgeMethod,
    params,
  };
}

export async function dispatchSlotgridBridgeCall(
  raw: string,
  handlers: Partial<SlotgridBridgeHandlers>,
): Promise<BridgeResponse | null> {
  const request = parseBridgeRequest(raw);
  if (!request) return null;
  const handler = handlers[request.method];
  if (typeof handler !== 'function') {
    return {
      kind: 'rpc-result',
      id: request.id,
      ok: false,
      error: `未注册的原生能力方法：${request.method}`,
    };
  }
  try {
    const data = await handler(request.params);
    return {
      kind: 'rpc-result',
      id: request.id,
      ok: true,
      data: data === undefined ? null : data,
    };
  } catch (error) {
    return {
      kind: 'rpc-result',
      id: request.id,
      ok: false,
      error: error instanceof Error && error.message ? error.message : '原生桥接调用失败。',
    };
  }
}

function mapLegacyBuildingKind(kind: string): BuildingKind {
  if (kind === 'dorm') return 'dorm';
  if (kind === 'food') return 'canteen';
  if (kind === 'parcel') return 'depot';
  if (kind === 'teaching') return 'teaching';
  return 'library';
}

// This projection and placement search also run in the standalone Web editor.
type LayoutPoint = { x: number; y: number };
type LayoutFootprint = { w?: number; d?: number };
type LayoutNode = LayoutPoint & LayoutFootprint;

const CAMPUS_PLATE = [[8,120],[168,14],[378,83],[378,139],[175,228],[8,176]];
function baseDimensions(node: LayoutFootprint) {
  return { w: (Number(node.w) || 20) + 2, d: (Number(node.d) || 14) + 2 };
}
function baseCorners(node: LayoutNode) {
  const { x, y } = node, { w, d } = baseDimensions(node);
  return [[x-w+d,y-(w+d)/2],[x+w+d,y+(w-d)/2],[x+w-d,y+(w+d)/2],[x-w-d,y+(d-w)/2]];
}
function fitsCampusPlate(node: LayoutNode) {
  const corners = baseCorners(node);
  return CAMPUS_PLATE.every(([ax,ay], index) => {
    const [bx,by] = CAMPUS_PLATE[(index+1)%CAMPUS_PLATE.length];
    const dx = bx-ax, dy = by-ay, inset = 4*Math.hypot(dx,dy);
    return corners.every(([x,y]) => dx*(y-ay)-dy*(x-ax) >= inset
      && dx*(y-2.5-ay)-dy*(x-ax) >= inset);
  });
}
function campusBasesOverlap(a: LayoutNode,b: LayoutNode) {
  const dx = a.x-b.x, dy = a.y-b.y;
  const aa = baseDimensions(a), bb = baseDimensions(b);
  // Invert the isometric projection and apply the separating axes of the two bases.
  const isoOverlap = Math.abs(dy+dx/2) < aa.w+bb.w+2 && Math.abs(dy-dx/2) < aa.d+bb.d+2;
  return isoOverlap || (Math.abs(dx)<40 && Math.abs(dy)<30);
}
export function findCampusPosition(building: LayoutFootprint, occupied: readonly LayoutNode[], preferred: LayoutPoint): LayoutPoint | null {
  let best: LayoutPoint | null = null;
  let bestScore = Infinity;
  const tryPosition = (point: LayoutPoint) => {
    const candidate = { ...building, ...point };
    if (!fitsCampusPlate(candidate) || occupied.some(other => campusBasesOverlap(candidate,other))) return;
    const dx = point.x-preferred.x, dy = point.y-preferred.y;
    let score = dx*dx+2*dy*dy;
    for (const other of occupied) {
      const base = baseDimensions(other), own = baseDimensions(candidate);
      const sum = base.w+base.d+own.w+own.d;
      const distance = Math.hypot((point.x-other.x)/(sum*.85),(point.y-other.y)/(sum*.55));
      score += 2400*Math.max(0,1-distance)**2;
    }
    if (score < bestScore) { bestScore = score; best = point; }
  };
  tryPosition({ x: preferred.x, y: preferred.y });
  for (let y=24; y<=216; y+=4) {
    for (let x=20; x<=368; x+=4) tryPosition({ x,y });
  }
  return best;
}

function normalizePlaceKey(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/[\s\-–—_·()（）]+/g, '');
}

function matchWhitelistEntry(
  name: string,
  aliases: readonly string[],
  whitelist: readonly string[],
): string | null {
  const candidates = [name, ...aliases].map(normalizePlaceKey).filter(Boolean);
  for (const target of whitelist) {
    const key = normalizePlaceKey(target);
    if (!key) continue;
    if (candidates.some((cand) => cand === key || cand.includes(key) || key.includes(cand))) {
      return target;
    }
  }
  return null;
}

/**
 * 将 AI 校园建图专员（02A MAPPER）返回的 MappedCampusGraph 增量并入当前 CampusProfileV2。
 * 当传入 strictWhitelist 时，强制只允许落位白名单内的建筑（绝不额外生成无关楼宇）。
 */
export function mergeMappedGraphIntoCampusV2(
  existing: CampusProfileV2,
  mapped: MappedCampusGraph,
  options?: { strictWhitelist?: readonly string[] },
): { campus: CampusProfileV2; addedNodes: number; addedEdges: number; addedNodeNames: string[] } {
  let current = {
    ...existing,
    nodes: existing.nodes.map((node) => ({ ...node, aliases: [...node.aliases] })),
    edges: existing.edges.map((edge) => ({ ...edge })),
  };
  let addedNodes = 0;
  let addedEdges = 0;
  const addedNodeNames: string[] = [];

  const whitelist = (options?.strictWhitelist ?? [])
    .map((item) => item.trim())
    .filter(Boolean);
  const useWhitelist = whitelist.length > 0;
  const preferredPosition = (index: number) => ({ x: 82 + (index % 4) * 70, y: 70 + (Math.floor(index / 4) % 3) * 45 });

  const findNodeByName = (name: string) => {
    const trimmed = name.trim();
    const key = normalizePlaceKey(trimmed);
    return current.nodes.find((node) =>
      node.name === trimmed
      || node.aliases.includes(trimmed)
      || normalizePlaceKey(node.name) === key
      || node.aliases.some((alias) => normalizePlaceKey(alias) === key),
    );
  };

  for (const [index, place] of (mapped.places ?? []).entries()) {
    const name = place.name?.trim();
    if (!name || findNodeByName(name)) continue;
    const rawAliases = Array.isArray(place.aliases)
      ? place.aliases.filter((a): a is string => typeof a === 'string' && Boolean(a.trim())).map((a) => a.trim())
      : [];
    let aliases = [...rawAliases];
    if (useWhitelist) {
      const target = matchWhitelistEntry(name, aliases, whitelist);
      if (!target) continue; // 硬白名单拦截：严禁新增列表之外的任何楼宇
      if (normalizePlaceKey(target) !== normalizePlaceKey(name) && !aliases.includes(target)) {
        aliases = [...aliases, target];
      }
    }
    const kind = mapLegacyBuildingKind(place.kind);
    const pos = findCampusPosition(presetDimensions(kind, 'M'), current.nodes, preferredPosition(index));
    if (!pos) continue;
    current = addBuildingToCampus(
      current,
      {
        name,
        kind,
        x: pos.x,
        y: pos.y,
        sizePreset: 'M',
        aliases,
      },
      { autoConnectNearest: 1 },
    );
    addedNodes += 1;
    addedNodeNames.push(name);
  }

  // 若白名单中仍有 AI 漏掉的建筑，确定性补齐且接入最近节点，确保所选即所得
  if (useWhitelist) {
    for (const [index, target] of whitelist.entries()) {
      if (findNodeByName(target)) continue;
      const kind = /食堂|餐厅/.test(target) ? 'canteen'
        : /宿舍|公寓|寝室/.test(target) ? 'dorm'
          : /驿站|快递/.test(target) ? 'depot'
            : /图书/.test(target) ? 'library' : 'teaching';
      const pos = findCampusPosition(presetDimensions(kind, 'M'), current.nodes, preferredPosition(index + 3));
      if (!pos) continue;
      current = addBuildingToCampus(
        current,
        {
          name: target,
          kind,
          x: pos.x,
          y: pos.y,
          sizePreset: 'M',
          aliases: [],
        },
        { autoConnectNearest: 1 },
      );
      addedNodes += 1;
      addedNodeNames.push(target);
    }
  }

  for (const edge of mapped.edges ?? []) {
    const from = findNodeByName(edge.from);
    const to = findNodeByName(edge.to);
    if (!from || !to || from.id === to.id) continue;
    const alreadyExists = current.edges.some(
      (candidate) => (candidate.from === from.id && candidate.to === to.id)
        || (candidate.from === to.id && candidate.to === from.id),
    );
    if (alreadyExists) continue;
    current = toggleEdgeBetweenNodes(current, from.id, to.id, 'normal');
    const walkMin = Number.isFinite(edge.walkMinutes) ? Math.max(1, Math.round(edge.walkMinutes)) : 5;
    current = {
      ...current,
      edges: current.edges.map((item, idx) => (idx === current.edges.length - 1 ? { ...item, walkMin } : item)),
    };
    addedEdges += 1;
  }

  return { campus: current, addedNodes, addedEdges, addedNodeNames };
}
