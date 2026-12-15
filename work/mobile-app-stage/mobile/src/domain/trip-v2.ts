import type {
  ActiveTripExecution,
  CampusProfileV2,
  EventCredential,
  MobilityProfile,
  TripStopState,
} from './contracts.ts';
import { computeShortestPathV2, resolveCampusV2ToPlannerEdges } from './campus-v2.ts';
import { audit, plan } from './planner.ts';
import type { ScheduleCourse } from './schedule-intelligence.ts';
import type { CampusNodeV2 } from './contracts.ts';
import type { CampusSnapshot, RoutePlan } from './types.ts';

export type StandbyBrief = {
  mode: 'idle' | 'class';
  originNodeId: string;
  goalNodeId: string;
  originSource: 'manual' | 'previous_course' | 'default' | 'class';
  currentCourse: ScheduleCourse | null;
  nextCourse: ScheduleCourse | null;
  classProgress: number;
  remainingClassMin: number;
  countdownMin: number | null;
  travelMin: number | null;
  netFreeMin: number;
};

export type TripTelemetry = {
  currentNodeId: string;
  goalNodeId: string;
  routeNodeIds: string[];
  routeMinutes: number | null;
  arrivalMin: number | null;
  marginMin: number | null;
  remainingSnapshot: CampusSnapshot;
  remainingPlan: RoutePlan;
};

export type MarginGauge = {
  filled: number;
  level: 'nominal' | 'warn' | 'critical';
};

const PLAIN_CREDENTIAL: EventCredential = { kind: 'plain', code: null, note: '' };
const CREDENTIAL_TITLES: Record<EventCredential['kind'], string> = {
  pickup: '快递取件凭据',
  food: '餐饮取餐凭据',
  booking: '预约核销凭据',
  plain: '顺路事务',
};

function localDateString(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function localMinute(date: Date): number {
  return date.getHours() * 60 + date.getMinutes();
}

function parseTime(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function courseEndMinute(campus: CampusProfileV2, course: ScheduleCourse): number {
  if (Number.isFinite(course.end_time)) return course.end_time;
  const period = campus.periodSchedule.periods.find((candidate) => parseTime(candidate.startTime) === course.time);
  return (period && parseTime(period.endTime)) ?? course.time + 50;
}

function findCourseNode(campus: CampusProfileV2, course: ScheduleCourse | null | undefined): CampusNodeV2 | undefined {
  if (!course || course.delivery === 'online') return undefined;
  return findNode(campus, course.place);
}

function findNode(campus: CampusProfileV2, place: string | null | undefined): CampusNodeV2 | undefined {
  if (!place) return undefined;
  const normalized = place.trim().toLocaleLowerCase();
  return campus.nodes.find((node) => node.id.toLocaleLowerCase() === normalized
    || node.code.toLocaleLowerCase() === normalized
    || node.name.trim().toLocaleLowerCase() === normalized
    || node.aliases.some((alias) => alias.trim().toLocaleLowerCase() === normalized));
}

function requireNode(campus: CampusProfileV2, value: string, label: string): CampusNodeV2 {
  const node = findNode(campus, value);
  if (!node) throw new Error(`${label}“${value}”无法对应到当前校园建筑。`);
  return node;
}

function activeCoursesForDate(courses: readonly ScheduleCourse[], date: string, weekday: number): ScheduleCourse[] {
  return courses.filter((course) => course.weekdays.includes(weekday)
    && course.valid_from <= date && course.valid_to >= date)
    .sort((left, right) => left.time - right.time || left.end_time - right.end_time || left.place.localeCompare(right.place));
}

export function deriveStandbyBrief(
  campus: CampusProfileV2,
  courses: readonly ScheduleCourse[],
  mobility: MobilityProfile,
  nowDate: Date,
  manualOriginNodeId?: string | null,
): StandbyBrief {
  if (!Number.isFinite(nowDate.getTime())) throw new Error('当前日期无效。');
  const date = localDateString(nowDate);
  const weekday = ((nowDate.getDay() + 6) % 7) + 1;
  const now = localMinute(nowDate);
  const today = activeCoursesForDate(courses, date, weekday);
  const currentCourse = today.find((course) => course.time <= now && now < courseEndMinute(campus, course)) ?? null;
  const nextCourse = today.find((course) => course.time > now
    || (currentCourse !== null && course.time >= courseEndMinute(campus, currentCourse))) ?? null;

  if (currentCourse) {
    const lockedNode = findCourseNode(campus, currentCourse);
    const originNodeId = lockedNode?.id ?? campus.defaultStartNodeId;
    const goalNodeId = findCourseNode(campus, nextCourse)?.id ?? campus.defaultGoalNodeId;
    const end = courseEndMinute(campus, currentCourse);
    const duration = Math.max(1, end - currentCourse.time);
    const progress = Math.min(1, Math.max(0, (now - currentCourse.time) / duration));
    const route = computeShortestPathV2(campus, originNodeId, goalNodeId, mobility);
    return {
      mode: 'class', originNodeId, goalNodeId, originSource: 'class', currentCourse, nextCourse,
      classProgress: progress, remainingClassMin: Math.max(0, end - now),
      countdownMin: nextCourse ? Math.max(0, nextCourse.time - now) : null,
      travelMin: route?.minutes ?? null, netFreeMin: 0,
    };
  }

  const previousCourse = [...today].reverse().find((course) => courseEndMinute(campus, course) <= now) ?? null;
  const manualNode = manualOriginNodeId ? findNode(campus, manualOriginNodeId) : undefined;
  const previousNode = findCourseNode(campus, previousCourse);
  const defaultNode = findNode(campus, campus.defaultStartNodeId);
  const origin = manualNode ?? previousNode ?? defaultNode ?? campus.nodes[0];
  if (!origin) throw new Error('当前校园没有可用的起点建筑。');
  const originSource: StandbyBrief['originSource'] = manualNode ? 'manual'
    : previousNode ? 'previous_course' : 'default';
  const goal = findCourseNode(campus, nextCourse) ?? findNode(campus, campus.defaultGoalNodeId) ?? origin;
  const route = computeShortestPathV2(campus, origin.id, goal.id, mobility);
  const countdownMin = nextCourse ? Math.max(0, nextCourse.time - now) : null;
  const commuteMin = previousCourse?.delivery === 'online' ? 0 : route?.minutes ?? null;
  const netFreeMin = countdownMin === null ? 0
    : commuteMin === null ? 0 : Math.max(0, countdownMin - commuteMin);
  return {
    mode: 'idle', originNodeId: origin.id, goalNodeId: goal.id, originSource,
    currentCourse: null, nextCourse, classProgress: 0, remainingClassMin: 0,
    countdownMin, travelMin: commuteMin, netFreeMin,
  };
}

export function buildActiveTripExecutionFromConfirmed(
  campus: CampusProfileV2,
  mobility: MobilityProfile,
  snapshot: CampusSnapshot,
  confirmedPlan: RoutePlan,
  receiptsByPlace: Readonly<Record<string, EventCredential>> = {},
): ActiveTripExecution {
  if (confirmedPlan.status !== 'ok' || confirmedPlan.arrival === null) {
    throw new Error('只有已确认且可行的行程方案才能开始执行。');
  }
  const errors = validatePlan(snapshot, confirmedPlan);
  if (errors.length) throw new Error(`已确认路线校验失败：${errors[0]}`);
  const start = requireNode(campus, snapshot.start, '行程起点');
  const goal = requireNode(campus, snapshot.goal, '行程终点');
  const taskById = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const stops: TripStopState[] = [];
  let previousNode = start;
  for (const [index, plannedStop] of confirmedPlan.stops.entries()) {
    const task = taskById.get(plannedStop.id);
    if (!task) throw new Error(`路线站点“${plannedStop.id}”没有对应的待办。`);
    const node = findNode(campus, task.place) ?? findNode(campus, plannedStop.place);
    if (!node) throw new Error(`站点“${task.place}”无法对应到当前校园建筑。`);
    const route = computeShortestPathV2(campus, previousNode.id, node.id, mobility);
    if (!route) throw new Error(`从“${previousNode.name}”到“${node.name}”没有可用路线。`);
    stops.push({
      stopId: task.id,
      nodeId: node.id,
      placeName: node.name,
      label: task.label,
      credential: findReceipt(receiptsByPlace, task.id, task.place, node) ?? PLAIN_CREDENTIAL,
      estMoveMin: route.minutes,
      estHandleMin: plannedStop.end - Math.max(plannedStop.arrival, task.opens),
      queueDeltaMin: 0,
      driftMin: 0,
      status: index === 0 ? 'traveling' : 'pending',
    });
    previousNode = node;
  }
  if (!computeShortestPathV2(campus, previousNode.id, goal.id, mobility)) {
    throw new Error(`从“${previousNode.name}”到“${goal.name}”没有可用路线。`);
  }
  const nowIso = new Date().toISOString();
  return {
    tripId: `trip-${campus.id}-${nowIso}`,
    campusId: campus.id,
    mobilityId: mobility.id,
    phase: 'travel',
    currentStopIndex: 0,
    legStartedAtIso: nowIso,
    snapshot: { ...snapshot, tasks: snapshot.tasks.map((task) => ({ ...task })) },
    plan: { ...confirmedPlan, stops: confirmedPlan.stops.map((stop) => ({ ...stop })), skipped: [...confirmedPlan.skipped], advice: [...confirmedPlan.advice] },
    stops,
    isIncidentActive: false,
    updatedAt: nowIso,
  };
}

function findReceipt(
  receipts: Readonly<Record<string, EventCredential>>,
  taskId: string,
  taskPlace: string,
  node: CampusNodeV2,
): EventCredential | undefined {
  const keys = [taskId, taskPlace, node.id, node.code, node.name, ...node.aliases];
  for (const key of keys) {
    const credential = receipts[key];
    if (isCredential(credential)) return { ...credential };
  }
  return undefined;
}

function isCredential(value: unknown): value is EventCredential {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<EventCredential>;
  return (candidate.kind === 'pickup' || candidate.kind === 'food' || candidate.kind === 'booking' || candidate.kind === 'plain')
    && (candidate.code === null || typeof candidate.code === 'string')
    && typeof candidate.note === 'string';
}

export function buildQuickDemoTripExecution(
  campus: CampusProfileV2,
  mobility: MobilityProfile,
  originNodeId: string,
  goalNodeId: string,
  budgetMin: number,
): ActiveTripExecution {
  if (!Number.isInteger(budgetMin) || budgetMin < 1 || budgetMin > 960) {
    throw new Error('演示行程预算须为 1 至 960 分钟的整数。');
  }
  const origin = requireNode(campus, originNodeId, '演示起点');
  const goal = requireNode(campus, goalNodeId, '演示终点');
  const route = computeShortestPathV2(campus, origin.id, goal.id, mobility);
  if (!route) throw new Error('这两个建筑之间没有可通行路线。');
  const demoNodeId = route.nodeIds.length > 2 ? route.nodeIds[1] : goal.id;
  const demoNode = requireNode(campus, demoNodeId, '演示站点');
  const now = 480;
  const deadline = now + budgetMin;
  const task = {
    id: `demo-stop-${origin.id}-${goal.id}`,
    label: '示范顺路站',
    place: demoNode.name,
    service: 0,
    opens: 0,
    closes: 1440,
    queue: 0,
    required: true,
    priority: 0,
  };
  const snapshot: CampusSnapshot = {
    start: origin.name,
    goal: goal.name,
    now,
    deadline,
    edges: resolveCampusV2ToPlannerEdges(campus, mobility),
    tasks: [task],
  };
  const demoPlan = plan(snapshot);
  if (demoPlan.status !== 'ok' || demoPlan.stops.length !== 1) {
    throw new Error('当前时间预算不足以完成这段演示路线。');
  }
  return buildActiveTripExecutionFromConfirmed(campus, mobility, snapshot, demoPlan);
}

export function formatCredentialCard(credential: EventCredential): {
  title: string;
  code: string;
  note: string;
  showBarcode: boolean;
} {
  const kind = credential?.kind;
  const validKind = kind === 'pickup' || kind === 'food' || kind === 'booking' || kind === 'plain' ? kind : 'plain';
  const code = validKind === 'plain' || typeof credential.code !== 'string' ? '' : credential.code.trim();
  return {
    title: CREDENTIAL_TITLES[validKind],
    code,
    note: typeof credential.note === 'string' ? credential.note.trim() : '',
    showBarcode: validKind !== 'plain' && code.length > 0,
  };
}

export function computeMarginGauge(marginMin: number | null, totalBudgetMin: number): MarginGauge {
  const validMargin = typeof marginMin === 'number' && Number.isFinite(marginMin);
  const validBudget = Number.isFinite(totalBudgetMin) && totalBudgetMin > 0;
  const filled = validMargin && validBudget
    ? Math.min(24, Math.max(0, Math.ceil((marginMin / totalBudgetMin) * 24)))
    : 0;
  const level = !validMargin || marginMin <= 5 ? 'critical'
    : marginMin <= 10 ? 'warn' : 'nominal';
  return { filled, level };
}

export function getTripTelemetry(
  campus: CampusProfileV2,
  mobility: MobilityProfile,
  execution: ActiveTripExecution,
  nowDate: Date,
): TripTelemetry {
  if (!Number.isFinite(nowDate.getTime())) throw new Error('当前日期无效。');
  const goal = requireNode(campus, execution.snapshot.goal, '行程终点');
  const currentNode = currentExecutionNode(campus, execution, goal);
  const priorElapsed = execution.stops.slice(0, execution.currentStopIndex)
    .filter((stop) => stop.status === 'cleared')
    .reduce((total, stop) => total + stop.estMoveMin + stop.estHandleMin + stop.queueDeltaMin, 0);
  const legStartedAt = Date.parse(execution.legStartedAtIso);
  if (!Number.isFinite(legStartedAt)) throw new Error('行程开始时间无效。');
  const elapsedOnCurrentLeg = Math.max(0, (nowDate.getTime() - legStartedAt) / 60_000);
  const currentMinute = Math.min(1440, Math.max(0, Math.floor(execution.snapshot.now + priorElapsed + elapsedOnCurrentLeg)));
  const activeStop = execution.stops[execution.currentStopIndex];
  const stopById = new Map(execution.stops.map((stop) => [stop.stopId, stop]));
  const selectedIds = new Set(execution.plan.stops.map((stop) => stop.id));
  const tasks = execution.snapshot.tasks.filter((task) => {
    const stop = stopById.get(task.id);
    return selectedIds.has(task.id) && stop !== undefined && stop.status !== 'cleared' && stop.status !== 'skipped';
  }).map((task) => {
    const stop = stopById.get(task.id)!;
    if (task.id !== activeStop?.stopId || stop.status !== 'handling' || !stop.actualArriveIso) return { ...task };
    const arrivedAt = Date.parse(stop.actualArriveIso);
    const elapsedHandlingMin = Number.isFinite(arrivedAt) ? Math.max(0, (nowDate.getTime() - arrivedAt) / 60_000) : 0;
    const queue = Math.max(0, stop.estHandleMin - task.service) + stop.queueDeltaMin;
    const remainingQueue = Math.max(0, queue - elapsedHandlingMin);
    const spentQueue = Math.min(queue, elapsedHandlingMin);
    const spentService = Math.max(0, elapsedHandlingMin - spentQueue);
    return { ...task, queue: remainingQueue, queueBuckets: undefined, service: Math.max(0, task.service - spentService) };
  });
  const remainingSnapshot: CampusSnapshot = {
    ...execution.snapshot,
    start: currentNode.name,
    now: currentMinute,
    edges: resolveCampusV2ToPlannerEdges(campus, mobility),
    tasks,
  };
  const remainingPlan = plan(remainingSnapshot);
  const plannedNodeIds = remainingPlan.status === 'ok'
    ? remainingPlan.stops.map((stop) => {
      const task = tasks.find((candidate) => candidate.id === stop.id);
      return task ? findNode(campus, task.place)?.id ?? findNode(campus, stop.place)?.id ?? null : null;
    }).filter((nodeId): nodeId is string => nodeId !== null)
    : [];
  const routePoints = [currentNode.id, ...plannedNodeIds, goal.id];
  const routeNodeIds: string[] = [routePoints[0]];
  let routeMinutes = 0;
  for (let index = 1; index < routePoints.length; index += 1) {
    const leg = computeShortestPathV2(campus, routePoints[index - 1], routePoints[index], mobility);
    if (!leg) {
      routeMinutes = Number.POSITIVE_INFINITY;
      break;
    }
    routeMinutes += leg.minutes;
    routeNodeIds.push(...leg.nodeIds.slice(1));
  }
  const finiteRouteMinutes = Number.isFinite(routeMinutes) ? routeMinutes : null;
  const arrivalMin = remainingPlan.status === 'ok' ? remainingPlan.arrival : null;
  return {
    currentNodeId: currentNode.id,
    goalNodeId: goal.id,
    routeNodeIds,
    routeMinutes: finiteRouteMinutes,
    arrivalMin,
    marginMin: arrivalMin === null ? null : execution.snapshot.deadline - arrivalMin,
    remainingSnapshot,
    remainingPlan,
  };
}

function currentExecutionNode(
  campus: CampusProfileV2,
  execution: ActiveTripExecution,
  goal: CampusNodeV2,
): CampusNodeV2 {
  if (execution.phase === 'finish' || execution.phase === 'class') return goal;
  const currentStop = execution.stops[execution.currentStopIndex];
  if (currentStop?.status === 'handling' || currentStop?.actualArriveIso) {
    return requireNode(campus, currentStop.nodeId, '当前站点');
  }
  const priorVisitedStop = execution.stops.slice(0, execution.currentStopIndex).reverse()
    .find((stop) => stop.status === 'cleared' || stop.actualDoneIso || stop.actualArriveIso);
  return priorVisitedStop ? requireNode(campus, priorVisitedStop.nodeId, '上一站点')
    : requireNode(campus, execution.snapshot.start, '行程起点');
}

function validatePlan(snapshot: CampusSnapshot, confirmedPlan: RoutePlan): string[] {
  if (confirmedPlan.arrival === null) return ['路线缺少预计到达时间。'];
  if (!Array.isArray(snapshot.tasks) || confirmedPlan.stops.some((stop) => !snapshot.tasks.some((task) => task.id === stop.id))) {
    return ['路线包含未知站点。'];
  }
  if (confirmedPlan.arrival < snapshot.now || confirmedPlan.arrival > snapshot.deadline) return ['路线到达时间超出课间时限。'];
  const ids = new Set<string>();
  for (const stop of confirmedPlan.stops) {
    if (ids.has(stop.id)) return ['路线包含重复站点。'];
    ids.add(stop.id);
  }
  return audit(snapshot, confirmedPlan);
}
