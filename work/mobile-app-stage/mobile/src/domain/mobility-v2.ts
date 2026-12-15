import { audit, plan } from './planner.ts';
import type { CampusSnapshot, CampusTask, RoutePlan } from './types.ts';
import {
  BASE_WALK_SPEED_KMH,
  DEFAULT_MOBILITY_PROFILES,
  MEMORY_GUARDRAILS,
  type ActiveTripExecution,
  type CampusProfileV2,
  type IncidentRecoveryOption,
  type MobilityProfile,
  type TripStopState,
} from './contracts.ts';
import { resolveCampusV2ToPlannerEdges } from './campus-v2.ts';
export { resolveNodeQueueMinutes } from './queue-buckets.ts';

export function withCampusQueueBuckets(snapshot: CampusSnapshot, campus: CampusProfileV2): CampusSnapshot {
  return { ...snapshot, tasks: snapshot.tasks.map((task) => {
    const station = campus.nodes.find((node) => [node.id, node.name, node.code, ...node.aliases].includes(task.place));
    return task.kind !== 'learning' && station?.queueBuckets ? { ...task, queueBuckets: station.queueBuckets } : task;
  }) };
}

const SIGNIFICANT_SAVING_MIN = 3;

export function speedToRatio(speedKmh: number): number {
  if (!Number.isFinite(speedKmh) || speedKmh <= 0) throw new Error('通行速度必须大于 0。');
  return BASE_WALK_SPEED_KMH / speedKmh;
}

export function ratioToSpeed(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) throw new Error('耗时倍率必须大于 0。');
  return BASE_WALK_SPEED_KMH / ratio;
}

export function classifyEpisodicOutlier(expectedMin: number, actualMin: number, completionState?: string): boolean {
  if (completionState === 'timeout' || completionState === 'interrupted' || completionState === 'unknown') return false;
  if (!Number.isFinite(expectedMin) || !Number.isFinite(actualMin)) return true;
  if (expectedMin <= 0) return false;
  const ratio = actualMin / expectedMin;
  return ratio > MEMORY_GUARDRAILS.OUTLIER_HIGH_RATIO
    ;
}

export type CreateCustomMobilityProfileInput = {
  id?: string;
  name: string;
  short: string;
  speedKmh?: number;
  ratio?: number;
  overheadMin?: number;
  allowStairs?: boolean;
};

export function createCustomMobilityProfile(input: CreateCustomMobilityProfileInput): MobilityProfile {
  if (!input.name.trim() || !input.short.trim()) throw new Error('通行方式名称和短标不能为空。');
  const speedKmh = input.speedKmh ?? ratioToSpeed(input.ratio ?? Number.NaN);
  const ratio = speedToRatio(speedKmh);
  if (input.ratio !== undefined && input.speedKmh !== undefined
      && (!Number.isFinite(input.ratio) || input.ratio <= 0 || Math.abs(input.ratio - ratio) > 1e-9)) {
    throw new Error('速度与耗时倍率不一致。');
  }
  if (!Number.isFinite(ratio)) throw new Error('通行速度必须大于 0。');
  const overheadMin = input.overheadMin ?? 0;
  if (!Number.isInteger(overheadMin) || overheadMin < 0) throw new Error('额外耗时必须是非负整数。');
  return {
    id: input.id?.trim() || `mobility-${input.short.trim().toLowerCase()}-${Math.round(speedKmh * 100)}`,
    name: input.name.trim(),
    short: input.short.trim().toUpperCase(),
    speedKmh,
    ratio,
    overheadMin,
    allowStairs: input.allowStairs ?? false,
  };
}

export function upsertMobilityProfile(
  profiles: readonly MobilityProfile[],
  profile: MobilityProfile,
): MobilityProfile[] {
  const existing = profiles.find((candidate) => candidate.id === profile.id);
  let normalized = { ...profile };
  if (existing && profile.speedKmh !== existing.speedKmh && profile.ratio === existing.ratio) {
    normalized.ratio = speedToRatio(profile.speedKmh);
  } else if (existing && profile.ratio !== existing.ratio && profile.speedKmh === existing.speedKmh) {
    normalized.speedKmh = ratioToSpeed(profile.ratio);
  }
  validateMobilityProfile(normalized);
  const transportChanged = !existing || normalized.speedKmh !== existing.speedKmh || normalized.ratio !== existing.ratio;
  if (transportChanged && normalized.builtin !== true
      && Math.abs(normalized.ratio - speedToRatio(normalized.speedKmh)) > 1e-9) {
    throw new Error('速度与耗时倍率不一致。');
  }
  const saved = existing?.builtin === true ? { ...normalized, builtin: true } : normalized;
  if (!existing) return [...profiles, saved];
  return profiles.map((candidate) => candidate.id === profile.id ? saved : candidate);
}

export function removeMobilityProfile(profiles: readonly MobilityProfile[], id: string): MobilityProfile[] {
  if (profiles.length <= 1) return [...profiles];
  if (!profiles.some((candidate) => candidate.id === id)) return [...profiles];
  return profiles.filter((candidate) => candidate.id !== id);
}

function validateMobilityProfile(profile: MobilityProfile): void {
  if (!profile.id.trim() || !profile.name.trim() || !profile.short.trim()) throw new Error('通行方式资料不完整。');
  if (!Number.isFinite(profile.speedKmh) || profile.speedKmh <= 0
      || !Number.isFinite(profile.ratio) || profile.ratio <= 0
      || !Number.isInteger(profile.overheadMin) || profile.overheadMin < 0) {
    throw new Error('请检查通行速度、耗时倍率和额外耗时。');
  }
}

export type FastestMobilityRecovery = {
  suggested: boolean;
  mobilityId: string | null;
  result: RoutePlan | null;
  savedMinutes: number;
  message: string;
};

export function suggestFastestMobilityRecovery(
  campus: CampusProfileV2,
  snapshot: CampusSnapshot,
  currentPlan: RoutePlan,
  currentMobilityId: string,
  profiles: readonly MobilityProfile[],
): FastestMobilityRecovery {
  const chosenIds = new Set(currentPlan.stops.map(({ id }) => id));
  const candidates: Array<{ profile: MobilityProfile; result: RoutePlan; savedMinutes: number }> = [];
  for (const profile of uniqueProfiles(profiles)) {
    if (profile.id === currentMobilityId) continue;
    const candidateSnapshot = withCampusQueueBuckets({ ...snapshot, edges: resolveCampusV2ToPlannerEdges(campus, profile) }, campus);
    const result = plan(candidateSnapshot);
    if (result.status !== 'ok' || audit(candidateSnapshot, result).length !== 0) continue;
    const candidateIds = new Set(result.stops.map(({ id }) => id));
    if ([...chosenIds].some((id) => !candidateIds.has(id))) continue;
    const savedMinutes = currentPlan.status === 'ok' && currentPlan.arrival !== null
      ? currentPlan.arrival - result.arrival!
      : Math.max(0, snapshot.deadline - result.arrival!);
    const rescues = currentPlan.status !== 'ok';
    const addsSelectedTask = [...candidateIds].some((id) => !chosenIds.has(id));
    if (rescues || addsSelectedTask || savedMinutes >= SIGNIFICANT_SAVING_MIN) {
      candidates.push({ profile, result, savedMinutes });
    }
  }
  candidates.sort((left, right) => {
    if (currentPlan.status !== 'ok') {
      return (left.result.arrival ?? Infinity) - (right.result.arrival ?? Infinity)
        || right.profile.speedKmh - left.profile.speedKmh
        || left.profile.id.localeCompare(right.profile.id);
    }
    return right.savedMinutes - left.savedMinutes
      || (left.result.arrival ?? Infinity) - (right.result.arrival ?? Infinity)
      || right.profile.speedKmh - left.profile.speedKmh
      || left.profile.id.localeCompare(right.profile.id);
  });
  const best = candidates[0];
  if (!best) return {
    suggested: false, mobilityId: null, result: null, savedMinutes: 0,
    message: '当前通行方式已满足行程要求，暂无线路审计通过的恢复方案。',
  };
  const saved = Number.isFinite(best.savedMinutes) ? Math.max(0, best.savedMinutes) : 0;
  return {
    suggested: true,
    mobilityId: best.profile.id,
    result: best.result,
    savedMinutes: saved,
    message: currentPlan.status !== 'ok'
      ? `切换${best.profile.name}后可恢复行程，并通过路线审计。`
      : `切换${best.profile.name}后通过路线审计${saved > 0 ? `，预计提前 ${saved} 分钟到达` : '，并可完成更多已选事项'}。`,
  };
}

export type TripExecutionEvent = 'arrive' | 'complete_stop' | 'skip_stop' | 'undo_stop' | 'add_queue' | 'finish_trip'
  | { type: 'arrive' }
  | { type: 'complete_stop' }
  | { type: 'skip_stop' }
  | { type: 'undo_stop' }
  | { type: 'finish_trip' }
  | { type: 'add_queue'; minutes?: number; value?: number; queueDeltaMin?: number };

export type ReversibleTripExecution = ActiveTripExecution & { undoSnapshot?: ActiveTripExecution };
export type AdvanceTwoBeatTripResult = { execution: ReversibleTripExecution; driftExceeded: boolean };

export function advanceTwoBeatTrip(
  execution: ActiveTripExecution,
  event: TripExecutionEvent,
  nowIso: string,
): AdvanceTwoBeatTripResult {
  const current = execution as ReversibleTripExecution;
  const normalizedEvent: Exclude<TripExecutionEvent, string> = typeof event === 'string'
    ? { type: event } as Exclude<TripExecutionEvent, string>
    : event;
  if (normalizedEvent.type === 'undo_stop') {
    if (!current.undoSnapshot) return { execution: { ...current, updatedAt: nowIso }, driftExceeded: false };
    const restored = { ...current.undoSnapshot, updatedAt: nowIso } as ReversibleTripExecution;
    delete restored.undoSnapshot;
    return { execution: restored, driftExceeded: false };
  }

  const eventMinutes = normalizedEvent.type === 'add_queue'
    ? (normalizedEvent.minutes ?? normalizedEvent.value ?? normalizedEvent.queueDeltaMin ?? 0)
    : 0;
  if (!Number.isFinite(Date.parse(nowIso)) || !Number.isInteger(eventMinutes) || eventMinutes < 0) {
    throw new Error('行程事件时间或额外排队分钟数无效。');
  }
  if (normalizedEvent.type === 'add_queue' && eventMinutes === 0) {
    return { execution: { ...current, updatedAt: nowIso }, driftExceeded: false };
  }

  const undoSnapshot = withoutUndo(current);
  const stops = current.stops.map((stop) => ({ ...stop }));
  const index = current.currentStopIndex;
  let phase = current.phase;
  let nextIndex = index;
  let driftExceeded = false;
  if (normalizedEvent.type === 'arrive') {
    const stop = stops[index];
    if (!stop || phase !== 'travel') return { execution: { ...current, updatedAt: nowIso }, driftExceeded: false };
    const elapsedMin = Math.max(0, (Date.parse(nowIso) - Date.parse(current.legStartedAtIso)) / 60_000);
    const drift = elapsedMin - stop.estMoveMin;
    stops[index] = { ...stop, actualArriveIso: nowIso, driftMin: stop.driftMin + drift, status: 'handling' };
    phase = 'handle';
    driftExceeded = Math.abs(drift) > MEMORY_GUARDRAILS.DRIFT_REAUDIT_THRESHOLD_MIN;
  } else if (normalizedEvent.type === 'complete_stop' || normalizedEvent.type === 'skip_stop') {
    const stop = stops[index];
    if (!stop || (normalizedEvent.type === 'complete_stop' && phase !== 'handle')) {
      return { execution: { ...current, updatedAt: nowIso }, driftExceeded: false };
    }
    const status = normalizedEvent.type === 'complete_stop' ? 'cleared' : 'skipped';
    stops[index] = {
      ...stop,
      status,
      ...(status === 'cleared' ? { actualDoneIso: nowIso } : {}),
    };
    nextIndex = nextPendingStop(stops, index + 1);
    phase = nextIndex < 0 ? 'finish' : 'travel';
  } else if (normalizedEvent.type === 'add_queue') {
    const stop = stops[index];
    if (!stop) return { execution: { ...current, updatedAt: nowIso }, driftExceeded: false };
    stops[index] = { ...stop, queueDeltaMin: stop.queueDeltaMin + eventMinutes };
  } else if (normalizedEvent.type === 'finish_trip') {
    if (phase !== 'finish') return { execution: { ...current, updatedAt: nowIso }, driftExceeded: false };
    phase = 'class';
  }
  const nextExecution: ReversibleTripExecution = {
    ...current,
    phase,
    currentStopIndex: nextIndex,
    stops,
    legStartedAtIso: phase === 'travel' && nextIndex !== index ? nowIso : current.legStartedAtIso,
    updatedAt: nowIso,
    undoSnapshot,
  };
  return { execution: nextExecution, driftExceeded };
}

function withoutUndo(execution: ReversibleTripExecution): ActiveTripExecution {
  const { undoSnapshot: _undoSnapshot, ...rest } = execution;
  return rest;
}

function nextPendingStop(stops: readonly TripStopState[], from: number): number {
  return stops.findIndex((stop, index) => index >= from && stop.status !== 'cleared' && stop.status !== 'skipped');
}

export function buildIncidentRecoveryOptions(
  campus: CampusProfileV2,
  execution: ActiveTripExecution,
  incidentMinutes: number,
  profiles: readonly MobilityProfile[],
): IncidentRecoveryOption[] {
  if (!Number.isFinite(incidentMinutes) || incidentMinutes < 0) throw new Error('突发耗时必须是非负分钟数。');
  const now = currentTripMinute(execution);
  const remaining = remainingTripSnapshot(campus, execution, now, incidentMinutes, execution.mobilityId, profiles);
  const baseline = plan(remaining);
  const baselineAudit = audit(remaining, baseline);
  const currentMobility = uniqueProfiles(profiles).find(({ id }) => id === execution.mobilityId);
  const switchCandidates = uniqueProfiles(profiles).filter(({ id }) => id !== execution.mobilityId)
    .map((profile) => {
      const snapshot = remainingTripSnapshot(campus, execution, now, incidentMinutes, profile.id, profiles);
      const result = plan(snapshot);
      const errors = audit(snapshot, result);
      return { profile, snapshot, result, valid: result.status === 'ok' && errors.length === 0 };
    })
    .filter((candidate) => candidate.valid
      && (baseline.status !== 'ok' || candidate.result.arrival! < baseline.arrival!))
    .sort((left, right) => left.result.arrival! - right.result.arrival! || left.profile.id.localeCompare(right.profile.id));
  const fastest = switchCandidates[0];
  const defer = deferOptionalTask(execution);
  const deferredSnapshot = remainingTripSnapshot(campus, execution, now, incidentMinutes, execution.mobilityId, profiles, defer?.id);
  const deferredPlan = plan(deferredSnapshot);
  const deferredStopIds = new Set(deferredPlan.stops.map(({ id }) => id));
  const completedStopIds = new Set(execution.stops
    .filter(({ status }) => status === 'cleared' || status === 'skipped').map(({ stopId }) => stopId));
  const selectedStopsPreserved = execution.plan.stops
    .filter(({ id }) => id !== defer?.id && !completedStopIds.has(id))
    .every(({ id }) => deferredStopIds.has(id));
  const deferredValid = defer !== null && deferredPlan.status === 'ok'
    && audit(deferredSnapshot, deferredPlan).length === 0 && selectedStopsPreserved;
  const goalSnapshot = directGoalSnapshot(campus, execution, now, incidentMinutes, currentMobility);
  const goalPlan = plan(goalSnapshot);
  const goalValid = goalPlan.status === 'ok' && audit(goalSnapshot, goalPlan).length === 0;
  const baselineMargin = baseline.status === 'ok' ? execution.snapshot.deadline - baseline.arrival! : null;
  const switchMargin = fastest ? execution.snapshot.deadline - fastest.result.arrival! : null;
  const deferMargin = deferredValid ? execution.snapshot.deadline - deferredPlan.arrival! : null;
  const abortMargin = goalValid ? execution.snapshot.deadline - goalPlan.arrival! : null;
  return [
    {
      action: 'switch_fast_mobility',
      title: '切换更快通行方式',
      detail: fastest
        ? `切换${fastest.profile.name}后，剩余行程预计${switchMargin! >= 0 ? '准时' : `晚到 ${Math.abs(switchMargin!)} 分钟`}。`
        : `未找到可通过路线审计的更快通行方式${baselineAudit.length ? `。当前方案：${baseline.reason}` : '。'}`,
      projectedMarginMin: switchMargin,
      ...(fastest ? { recommendedMobilityId: fastest.profile.id } : {}),
    },
    {
      action: 'defer_optional_to_pool',
      title: '将一项非必办站点放回待办池',
      detail: deferredValid
        ? `暂缓“${defer!.label}”后，剩余行程预计${deferMargin! >= 0 ? '准时' : `晚到 ${Math.abs(deferMargin!)} 分钟`}。`
        : '没有可暂缓且能通过路线审计的非必办站点。',
      projectedMarginMin: deferMargin,
      deferredStopIds: deferredValid && defer ? [defer.id] : [],
    },
    {
      action: 'abort_to_goal',
      title: '放弃顺路站点，直奔终点',
      detail: goalValid
        ? `直奔${execution.snapshot.goal}预计${abortMargin! >= 0 ? '准时到达' : `晚到 ${Math.abs(abortMargin!)} 分钟`}。`
        : '直达终点的路线未通过路线审计，或校园路网中没有可达路径。',
      projectedMarginMin: abortMargin,
    },
  ];
}

function remainingTripSnapshot(
  campus: CampusProfileV2,
  execution: ActiveTripExecution,
  now: number,
  incidentMinutes: number,
  mobilityId: string,
  profiles: readonly MobilityProfile[],
  excludedStopId?: string,
): CampusSnapshot {
  const nodeById = new Map(campus.nodes.map((node) => [node.id, node]));
  const stopById = new Map(execution.stops.map((stop) => [stop.stopId, stop]));
  const completed = new Set(execution.stops.filter(({ status }) => status === 'cleared' || status === 'skipped').map(({ stopId }) => stopId));
  const tasks = execution.snapshot.tasks.filter((task) => !completed.has(task.id) && task.id !== excludedStopId);
  const currentStop = execution.stops[execution.currentStopIndex];
  const isAtCurrentStop = currentStop?.status === 'handling' || Boolean(currentStop?.actualArriveIso);
  const start = plannerPlaceName(campus, currentTripStart(execution)) ?? execution.snapshot.start;
  const currentMinute = now + incidentMinutes;
  const remainingTasks = tasks.map((task) => {
    const stop = stopById.get(task.id);
    const isHandling = isAtCurrentStop && task.id === currentStop?.stopId;
    const queue = task.queue + (isHandling ? currentStop.queueDeltaMin : 0);
    let service = task.service;
    let remainingQueue = queue;
    if (isHandling && currentStop.actualArriveIso) {
      const elapsedHandlingMin = Math.max(0, (Date.parse(execution.updatedAt) - Date.parse(currentStop.actualArriveIso)) / 60_000);
      const spentQueue = Math.min(remainingQueue, elapsedHandlingMin);
      remainingQueue -= spentQueue;
      service = Math.max(0, service - Math.max(0, elapsedHandlingMin - spentQueue));
    }
    return {
      ...task,
      place: plannerPlaceName(campus, task.place) ?? plannerPlaceName(campus, stop?.nodeId ?? '') ?? task.place,
      ...(isHandling ? { queue: remainingQueue, service } : {}),
    };
  });
  const profile = uniqueProfiles(profiles).find(({ id }) => id === mobilityId);
  return {
    ...execution.snapshot,
    start,
    now: currentMinute,
    edges: resolveCampusV2ToPlannerEdges(campus, profile ?? defaultProfile(mobilityId)),
    goal: plannerPlaceName(campus, execution.snapshot.goal) ?? execution.snapshot.goal,
    tasks: remainingTasks,
  };
}

function directGoalSnapshot(
  campus: CampusProfileV2,
  execution: ActiveTripExecution,
  now: number,
  incidentMinutes: number,
  mobility?: MobilityProfile,
): CampusSnapshot {
  const start = plannerPlaceName(campus, currentTripStart(execution)) ?? execution.snapshot.start;
  return {
    ...execution.snapshot,
    start,
    now: now + incidentMinutes,
    edges: resolveCampusV2ToPlannerEdges(campus, mobility ?? defaultProfile(execution.mobilityId)),
    goal: plannerPlaceName(campus, execution.snapshot.goal) ?? execution.snapshot.goal,
    tasks: [],
  };
}

function deferOptionalTask(execution: ActiveTripExecution): CampusTask | null {
  const current = execution.stops.slice(execution.currentStopIndex)
    .map(({ stopId }) => stopId);
  const remaining = new Set(current);
  return [...execution.snapshot.tasks].reverse()
    .find((task) => remaining.has(task.id) && !task.required) ?? null;
}

function plannerPlaceName(campus: CampusProfileV2, value: string): string | undefined {
  const node = campus.nodes.find(({ id, name, aliases }) => id === value || name === value || aliases.includes(value));
  return node?.name;
}

function currentTripStart(execution: ActiveTripExecution): string {
  const currentStop = execution.stops[execution.currentStopIndex];
  if (currentStop && (currentStop.status === 'handling' || currentStop.actualArriveIso)) return currentStop.nodeId;
  const previousStop = [...execution.stops.slice(0, execution.currentStopIndex)].reverse()
    .find((stop) => stop.status === 'cleared' || stop.actualDoneIso);
  return previousStop?.nodeId ?? execution.snapshot.start;
}

function currentTripMinute(execution: ActiveTripExecution): number {
  const updatedAt = Date.parse(execution.updatedAt);
  const legStartedAt = Date.parse(execution.legStartedAtIso);
  if (!Number.isFinite(updatedAt) || !Number.isFinite(legStartedAt)) throw new Error('行程更新时间无效。');
  const elapsedOnCurrentLeg = Math.max(0, (updatedAt - legStartedAt) / 60_000);
  const elapsedBeforeCurrentLeg = execution.stops.slice(0, execution.currentStopIndex)
    .filter((stop) => stop.status === 'cleared')
    .reduce((total, stop) => total + stop.estMoveMin + stop.estHandleMin + stop.queueDeltaMin, 0);
  return execution.snapshot.now + elapsedBeforeCurrentLeg + elapsedOnCurrentLeg;
}

function uniqueProfiles(profiles: readonly MobilityProfile[]): MobilityProfile[] {
  const source = profiles.length > 0 ? profiles : DEFAULT_MOBILITY_PROFILES;
  const byId = new Map<string, MobilityProfile>();
  for (const profile of source) byId.set(profile.id, profile);
  return [...byId.values()];
}

function defaultProfile(id: string): MobilityProfile {
  return DEFAULT_MOBILITY_PROFILES.find((profile) => profile.id === id) ?? DEFAULT_MOBILITY_PROFILES[0];
}
