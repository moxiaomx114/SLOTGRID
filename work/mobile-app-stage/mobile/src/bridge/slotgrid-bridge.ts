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
