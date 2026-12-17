/**
 * 《时隙协议 SLOTGRID》统一前后端强类型契约（Single Source of Truth）
 *
 * 规则：
 * 1. 所有领域引擎、SQLite 仓储、多级智能体与 RN 视图统一引用本文件类型；
 * 2. 严禁放宽联合类型或删除字段，严禁向 AuditorInput 注入任何 L1/L2/L3 记忆；
 * 3. 本文件仅作类型与常量定义，不引入任何 React Native / Expo 运行时依赖，保证 Node 单测可直接导入。
 */

import type { PeriodSchedule } from './custom-campus.ts';
import type { CampusSnapshot, RoutePlan } from './types.ts';

export type SyncV2EntityType =
  | 'campus_v2'
  | 'course_catalog'
  | 'day_override'
  | 'rest_rules'
  | 'unified_event'
  | 'scheduled_block'
  | 'habit_rule'
  | 'habit_instance'
  | 'episodic_sample'
  | 'l3_memory'
  | 'policy_version'
  | 'run_summary';

export type SyncV2Envelope<TPayload = unknown> = {
  schemaVersion: 2;
  changeId: string;
  entityType: SyncV2EntityType;
  entityId: string;
  campusId: string | null;
  baseRevision: number;
  revision: number;
  deleted: boolean;
  updatedAt: string;
  payload: TPayload | null;
};

export type SyncV2AuthorizationState = {
  authorizationRevision: number;
  allowL2Samples: boolean;
  allowL3Memory: boolean;
};

export type SyncV2DeviceAppliedRevision = {
  entityType: SyncV2EntityType;
  entityId: string;
  deviceAppliedRevision: number;
  appliedAt?: string;
};

export type SyncV2ProposalReceipt = {
  runId: string;
  proposalId: string;
  status: 'pending' | 'accepted' | 'rejected' | 'applied' | 'superseded';
  [key: string]: unknown;
};

export type SyncV2Conflict = {
  conflictId: string;
  entityType: SyncV2EntityType;
  entityId: string;
  campusId?: string | null;
  expectedRevision?: number;
  currentRevision: number;
  currentDeleted?: boolean;
  incomingPayload: unknown;
  incomingDeleted: boolean;
  currentPayload: unknown;
  status: 'open' | 'resolved';
  actorDeviceId: string | null;
  createdAt: string;
  updatedAt?: string;
};

export type SyncV2CourseCatalogPayload = {
  campusId: string;
  termId: string;
  courses: Array<{ courseId: string; [key: string]: unknown }>;
};

export type SyncV2PolicyMetric = Record<string, number | string | boolean | null>;

export type SyncV2PolicyVersionPayload = {
  channel: string;
  status: 'stable' | 'candidate' | 'rolled_back';
  fixedMetrics?: Record<string, SyncV2PolicyMetric>;
  holdoutMetrics?: Record<string, SyncV2PolicyMetric>;
  thresholds?: Record<string, number | string | boolean>;
  checks?: Array<{ status: 'pass' | 'fail'; reasons: string[]; [key: string]: unknown }>;
  integrityHashVerified?: boolean;
  integrityHash?: string;
  [key: string]: unknown;
};

export type SyncV2RunSummaryPayload = {
  runId: string;
  summary: string;
  proposals?: SyncV2ProposalReceipt[];
  [key: string]: unknown;
};

export type SyncV2EntityRecord = {
  entityType: SyncV2EntityType;
  entityId: string;
  revision: number;
  deleted: boolean;
  payload: unknown | null;
  updatedAt: string;
};

/* ============================================================================
 * 1. 校园档案与 2.5D / 2D 建筑路网契约
 * ========================================================================== */

export type BuildingKind = 'teaching' | 'dorm' | 'library' | 'canteen' | 'depot';
export type EdgeAttr = 'normal' | 'stairs' | 'blocked';
export type MapViewMode = '2.5d' | '2d';
export type BuildingSizePreset = 'S' | 'M' | 'L';

export type CampusVisualStyle = {
  strokeWidth?: number; tint?: string; windowDensity?: number; shadowDepth?: number;
};

export type BuildingModelSpec = {
  palette?: Partial<Record<'roof' | 'facade' | 'shade', string>>;
  parts: Array<{
    type: 'box' | 'gable' | 'roof' | 'dome' | 'wing' | 'plaza' | 'bridge';
    x?: number; y?: number; z?: number; w?: number; d?: number; h?: number; windows?: boolean;
    palette?: Partial<Record<'roof' | 'facade' | 'shade', string>>;
  }>;
};

export type CampusNodeV2 = {
  modelSpec?: BuildingModelSpec;
  visualStyle?: CampusVisualStyle;
  id: string;
  name: string;
  code: string;
  kind: BuildingKind;
  /** 逻辑画布坐标（0..400 × 0..220 坐标系，2.5D 与 2D 共享） */
  x: number;
  y: number;
  /** 2.5D 等轴测建筑参数（宽 / 深 / 高） */
  w: number;
  d: number;
  h: number;
  open: string;
  peakQueue: string;
  /** 3 桶高峰排队基线（分钟）：平时 / 午高峰 / 晚高峰 */
  queueBuckets?: { normal: number; lunch: number; evening: number };
  aliases: string[];
};

export type CampusEdgeV2 = {
  id: string;
  from: string;
  to: string;
  walkMin: number;
  bikeMin?: number;
  manualWalk?: boolean;
  attr: EdgeAttr;
  label: string;
};

export type CampusProfileV2 = {
  visualStyle?: CampusVisualStyle;
  buildingPresets?: Array<Record<string, unknown>>;
  id: string;
  school: string;
  name: string;
  /** 顶部遥测副带短代号（如 JLU-SOUTH / THU-MAIN / 自定义简称） */
  short: string;
  /** 默认常驻出发节点 ID */
  defaultStartNodeId: string;
  /** 默认上课终点节点 ID */
  defaultGoalNodeId: string;
  nodes: CampusNodeV2[];
  edges: CampusEdgeV2[];
  periodSchedule: PeriodSchedule;
  periodConfig?: {
    periodCount: number;
    afternoonStart: string;
    eveningStart: string;
    detectedFromSource: boolean;
  };
  builtin?: boolean;
  updatedAt: string;
};

/* ============================================================================
 * 2. 自定义通行方式契约（替代固定 walk / bike / snow）
 * ========================================================================== */

export type MobilityProfile = {
  id: string;
  name: string;
  /** 顶部遥测副带短标（如 WALK / BIKE / EBIKE / SNOW / SKATE） */
  short: string;
  /** 速度 km/h（与 ratio 双向联动，步行基准 4.8 km/h） */
  speedKmh: number;
  /** 相对步行的耗时倍率（步行 = 1.0，骑行 ≈ 0.44，雨雪 ≈ 1.28） */
  ratio: number;
  /** 起步/取车/停车额外耗时（分钟） */
  overheadMin: number;
  /** 是否允许通行 attr === 'stairs' 的台阶捷径 */
  allowStairs: boolean;
  builtin?: boolean;
};

export const BASE_WALK_SPEED_KMH = 4.8;

export const DEFAULT_MOBILITY_PROFILES: readonly MobilityProfile[] = [
  { id: 'walk', name: '步行', short: 'WALK', speedKmh: 4.8, ratio: 1.0, overheadMin: 0, allowStairs: true, builtin: true },
  { id: 'bike', name: '校园骑行', short: 'BIKE', speedKmh: 13.5, ratio: 0.44, overheadMin: 2, allowStairs: false, builtin: true },
  { id: 'ebike', name: '电动车', short: 'EBIKE', speedKmh: 19.0, ratio: 0.34, overheadMin: 3, allowStairs: false, builtin: true },
  { id: 'snow', name: '雨雪慢行', short: 'SNOW', speedKmh: 3.6, ratio: 1.28, overheadMin: 2, allowStairs: true, builtin: true },
] as const;

/* ============================================================================
 * 3. 课表单日覆盖与手动加课契约
 * ========================================================================== */

export type DayOverrideKind = 'cancel' | 'room_change' | 'online';

export type DayOverride = {
  id: string;
  campusId?: string;
  /** YYYY-MM-DD */
  date: string;
  /** 对应课程唯一标识（title|weekday|time） */
  courseKey: string;
  kind: DayOverrideKind;
  newPlace?: string;
  newRoom?: string;
  updatedAt: string;
};

export type ManualCourseInput = {
  title: string;
  place: string;
  room?: string;
  weekday: number;
  startTime: string;
  endTime: string;
  validFrom: string;
  validTo: string;
  delivery?: 'online' | 'offline';
};

/* ============================================================================
 * 4. 5 类统一事件池与 68%/32% 积木排程契约
 * ========================================================================== */

export type EventCategory = 'cycle' | 'ddl' | 'fixed' | 'habit' | 'errand';
export type EventBlockType = 'ddl' | 'fixed' | 'errand' | 'cycle' | 'habit';
export type EventPriority = 'HIGH' | 'MID' | 'LOW';
export type CredentialKind = 'pickup' | 'food' | 'booking' | 'plain';

export type EventCredential = {
  kind: CredentialKind;
  code: string | null;
  note: string;
};

export type UnifiedEvent = {
  id: string;
  title: string;
  category: EventCategory;
  durationMin: number;
  priority: EventPriority;
  orderRank?: number;
  dependsOnPrevious?: boolean;
  earliestStartMin?: number; latestEndMin?: number; blockedWeekdays?: number[];
  avoidWindows?: Array<{ date: string; startMin: number; endMin: number }>;
  afterEventRef?: string; splittable?: boolean; minChunkMin?: number;
  recurrence?: {
    range: '3d' | '7d' | 'rest_of_week' | 'weekdays';
    weekdays?: number[];
    timesPerWeek?: number;
    timePref?: 'any' | 'morning' | 'afternoon' | 'evening';
    anchorSameTime?: boolean;
  };
  /** 对应校园节点 ID 或地点名 */
  nodeId: string | null;
  /** 所属校区 ID；null/undefined 表示无固定地点的跨校区共享事项 */
  campusId?: string | null;
  placeName: string;
  /** 截止时间或固定时段描述（ISO 或人类可读） */
  deadlineText: string | null;
  /** 固定预约或硬截止分钟戳（用于确定性冲突与 DDL LOCK 校验） */
  deadlineIso: string | null;
  fixedStartMin?: number | null;
  fixedEndMin?: number | null;
  credential: EventCredential;
  completed: boolean;
  /** 最近一次完成的本地日期，用于周期事件的当日实例。 */
  lastCompletedDate?: string | null;
  /** 是否由 AI 估算生成（前端展示「AI估 · 可改」） */
  aiEstimated?: boolean;
  /** 来源追溯（兼容旧 inbox_notices / long_tasks 桥接） */
  sourceRef?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ScheduledBlockStatus = 'placed' | 'bumped' | 'done';

export type ScheduledBlock = {
  id: string;
  eventId: string;
  /** YYYY-MM-DD */
  date: string;
  gapId: string;
  startMin: number;
  endMin: number;
  /** 自动拆分大块时的片段编号（如 1/2, 2/2） */
  partIndex: number;
  partTotal: number;
  status: ScheduledBlockStatus;
  title?: string;
  kind?: string;
  ruleId?: string;
  /** 归属校区编号（切换校区时隔离重整，防止误将其他校区积木标为 bumped） */
  campusId?: string;
  /** 排程来源：manual 手动积木 / auto AI 自动排程 */
  source?: 'manual' | 'auto';
  updatedAt: string;
};

export type ScheduleUndoEntry = {
  opId: string;
  date: string;
  source: 'auto' | 'manual' | 'negotiate';
  label: string;
  beforeBlocks: ScheduledBlock[];
  afterBlocks: ScheduledBlock[];
  createdAt: string;
  undone?: boolean;
};

/* ============================================================================
 * 5. 01 行程三态两拍执行与在途突发契约
 * ========================================================================== */

export type TripPhase = 'idle' | 'travel' | 'handle' | 'finish' | 'class';

export type TripStopState = {
  stopId: string;
  nodeId: string;
  placeName: string;
  label: string;
  credential: EventCredential;
  estMoveMin: number;
  estHandleMin: number;
  queueDeltaMin: number;
  actualArriveIso?: string | null;
  actualDoneIso?: string | null;
  driftMin: number;
  status: 'pending' | 'traveling' | 'handling' | 'cleared' | 'skipped';
};

export type ActiveTripExecution = {
  tripId: string;
  campusId: string;
  mobilityId: string;
  phase: TripPhase;
  currentStopIndex: number;
  legStartedAtIso: string;
  snapshot: CampusSnapshot;
  plan: RoutePlan;
  stops: TripStopState[];
  isIncidentActive: boolean;
  updatedAt: string;
};

export type IncidentRecoveryAction = 'switch_fast_mobility' | 'defer_optional_to_pool' | 'abort_to_goal';

export type IncidentRecoveryOption = {
  action: IncidentRecoveryAction;
  title: string;
  detail: string;
  projectedMarginMin: number | null;
  recommendedMobilityId?: string;
  deferredStopIds?: string[];
};

/* ============================================================================
 * 6. L2 情景样本库、L1/L3 分层记忆与 4 环进化提案契约
 * ========================================================================== */

export type EpisodicSampleKind = 'travel' | 'handle' | 'queue' | 'negotiate' | 'focus';

export type EpisodicSample = {
  id: string;
  kind: EpisodicSampleKind;
  campusId: string;
  mobilityId: string | null;
  fromNodeId: string | null;
  toNodeId: string | null;
  expectedMin: number;
  actualMin: number;
  /** 突发插单产生的异常样本必须打标隔离，不参与速度校准和 L3 提炼 */
  isIncident: boolean;
  /** 离群值（> 2.5× 或 < 0.3×）自动标记过滤 */
  isOutlier: boolean;
  recordedAt: string;
  eventId?: string | null;
  taskType?: EventBlockType | null;
  outcome?: 'smooth' | 'blocked' | null;
  schemaVersion?: number;
  sessionId?: string;
  scheduledBlockId?: string;
  partIndex?: number;
  startedAtIso?: string;
  endedAtIso?: string;
  completionState?: 'complete' | 'partial' | 'abandoned' | 'timeout' | 'interrupted' | 'unknown';
  measurementSource?: string;
  activeMin?: number;
  pausedMin?: number;
  expectedP50Min?: number;
  expectedP80Min?: number;
  modelVersion?: string;
  taskPrototypeKey?: string;
  routeSignature?: string;
};

export type EpisodicSampleSummary = {
  campusId: string;
  campusTotal: number;
  campusValid: number;
  totalCount: number;
  excludedIncidents: number;
  excludedOutliers: number;
  byKind: Record<EpisodicSampleKind, number>;
  recent: EpisodicSample[];
};

export type MemoryScope = 'SUPERVISOR' | 'MAPPER' | 'ESTIMATOR' | 'PLANNER';

export type L1NegotiationTurn = {
  role: 'user' | 'assistant';
  text: string;
  diffSummary?: string;
  ddlLocked?: boolean;
  createdAt: string;
};

export type L3AtomicMemory = {
  id: string;
  /** 按角色严格隔离投喂；AUDITOR 不在允许域中 */
  scope: MemoryScope;
  topicKey: string;
  text: string;
  updatedAt: string;
};

export type EvolutionProposalKind = 'speed_calibration' | 'peak_queue' | 'schedule_habit' | 'place_alias';

export type EvolutionProposal = {
  id: string;
  kind: EvolutionProposalKind;
  title: string;
  sourceSummary: string;
  diffPreview: string;
  payloadJson: string;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: string;
  resolvedAt?: string | null;
};

/**
 * 独立审计员输入契约：
 * 编译级禁止传入任何 L1/L2/L3 记忆，确保审计只认 SQLite 实时硬约束。
 */
export type AuditorInput = {
  snapshot: CampusSnapshot;
  routePlan: RoutePlan;
  hardDeadlineEvents: readonly Pick<UnifiedEvent, 'id' | 'title' | 'deadlineIso' | 'durationMin'>[];
  proposedChanges?: readonly { eventId: string; fromStartMin: number; toStartMin: number; toEndMin?: number; toDate: string }[];
  restRules?: RestRules;
  existingBlocks?: readonly Pick<ScheduledBlock, 'date' | 'startMin' | 'endMin'>[];
  readonly l1Turns?: never;
  readonly l2Samples?: never;
  readonly l3Memories?: never;
};

/* ============================================================================
 * 7. 全局偏好、防卷规则、自定义短语与全量备份契约
 * ========================================================================== */

export type MotionLevel = 'full' | 'calm' | 'off';
export type PressureLevel = 'relaxed' | 'balanced' | 'sprint';
export type CustomPhraseKind = 'incident' | 'lazy';
export type DeletedBuiltinPhrases = { suggest: string[]; incident: string[] };

export type RestRules = {
  pressure: PressureLevel;
  lunchStart: string;
  lunchEnd: string;
  quietStart: string;
  quietEnd: string;
  maxConsecutiveBlocks: number;
  maxChunkMin?: number;
  weekdays?: number[];
};

export type AppPrefsV2 = {
  allowLanSync?: boolean;
  theme: 'day' | 'night';
  motion: MotionLevel;
  haptic: boolean;
  sound: boolean;
  notifications: boolean;
  autoClassView?: boolean;
  liveReminderEnabled?: boolean;
  floatingCapsuleEnabled?: boolean;
  mapView: MapViewMode;
  season: 'summer' | 'winter';
  periodShiftMin: number;
  minGapThresholdMin: number;
  guideDismissed: boolean;
  activeCampusId: string;
  activeMobilityId: string;
};

export type CustomPhrase = {
  id: string;
  kind: CustomPhraseKind;
  text: string;
  builtin?: boolean;
  createdAt: string;
};

export type PersonalBackupSnapshotV2 = {
  schemaVersion: 2;
  exportedAt: string;
  prefs: AppPrefsV2;
  restRules: RestRules;
  campuses: CampusProfileV2[];
  mobilityProfiles: MobilityProfile[];
  dayOverrides: DayOverride[];
  events: UnifiedEvent[];
  scheduledBlocks: ScheduledBlock[];
  l3Memories: L3AtomicMemory[];
  evolutionProposals: EvolutionProposal[];
  customPhrases: CustomPhrase[];
  campusTombstones?: string[];
  mobilityTombstones?: string[];
};

/* ============================================================================
 * 8. 统一常量与存储隔离键名
 * ========================================================================== */

export const SG_V2_STORAGE_KEYS = {
  CAMPUSES: 'sg_v2_campuses',
  CAMPUS_TOMBSTONES: 'sg_v2_campus_tombstones',
  MOBILITY_PROFILES: 'sg_v2_mobility_profiles',
  MOBILITY_TOMBSTONES: 'sg_v2_mobility_tombstones',
  DAY_OVERRIDES: 'sg_v2_day_overrides',
  REST_RULES: 'sg_v2_rest_rules',
  L3_MEMORIES: 'sg_v2_l3_memories',
  EVOLUTION_PROPOSALS: 'sg_v2_evolution_proposals',
  APP_PREFS: 'sg_v2_app_prefs',
  ACTIVE_TRIP_EXEC: 'sg_v2_active_trip_exec',
  SCHEDULE_UNDO_LOG: 'sg_v2_schedule_undo_log',
  EVENTS_INITIALIZED: 'sg_v2_events_initialized',
} as const;

export const MEMORY_GUARDRAILS = {
  L1_MAX_TURNS: 6,
  L3_MAX_ITEMS: 15,
  L3_MAX_TOTAL_CHARS: 350,
  OUTLIER_HIGH_RATIO: 2.5,
  OUTLIER_LOW_RATIO: 0.3,
  MIN_CALIBRATION_SAMPLES: 3,
  DRIFT_REAUDIT_THRESHOLD_MIN: 2,
} as const;

export const PRESSURE_FILL_RATIO: Record<PressureLevel, number> = {
  relaxed: 0.5,
  balanced: 0.65,
  sprint: 0.85,
};
