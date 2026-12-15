import type { CampusSnapshot, CampusTask, PlannedStop, RouteMetrics, RoutePlan } from './types';
import { resolveNodeQueueMinutes } from './queue-buckets.ts';

const MAX_TASKS = 8;
const INFINITY = Number.POSITIVE_INFINITY;

function validInteger(value: unknown, minimum = 0, maximum = Number.POSITIVE_INFINITY): value is number {
  return Number.isInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
}

function hasName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function readSnapshot(snapshot: CampusSnapshot) {
  if (!snapshot || !hasName(snapshot.start) || !hasName(snapshot.goal)) {
    throw new Error('请确认当前位置及下一节课的地点。');
  }
  if (!validInteger(snapshot.now, 0, 1440) || !validInteger(snapshot.deadline, 0, 1440)) {
    throw new Error('请确认当前时刻和当天最晚到达时刻。');
  }
  if (!Array.isArray(snapshot.tasks) || snapshot.tasks.length > MAX_TASKS) {
    throw new Error(`一次课间可安排最多 ${MAX_TASKS} 件事，请确认或拆分待办。`);
  }

  const ids = new Set<string>();
  for (const task of snapshot.tasks) {
    if (!task || !hasName(task.id) || !hasName(task.label) || !hasName(task.place)) {
      throw new Error('请补全每件待办的编号、名称和办理地点。');
    }
    if (ids.has(task.id)) {
      throw new Error(`待办编号重复：${task.id}，请重新确认。`);
    }
    ids.add(task.id);
    if (![task.service, task.queue, task.priority].every((value) => validInteger(value))) {
      throw new Error(`请确认“${task.label}”的办理时长、排队估算及优先级。`);
    }
    if (typeof task.required !== 'boolean') {
      throw new Error(`请确认“${task.label}”是否必办。`);
    }
    if (!validInteger(task.opens, 0, 1440) || !validInteger(task.closes, 0, 1440) || task.opens > task.closes) {
      throw new Error(`请确认“${task.label}”当天的办理时段。`);
    }
  }

  if (!Array.isArray(snapshot.edges)) {
    throw new Error('请提供路网。');
  }
  const graph = new Map<string, Array<{ place: string; minutes: number }>>();
  for (const edge of snapshot.edges) {
    if (!Array.isArray(edge) || edge.length !== 3 || !hasName(edge[0]) || !hasName(edge[1]) || !validInteger(edge[2])) {
      throw new Error('请确认步行路段的地点及分钟数。');
    }
    const [left, right, minutes] = edge;
    graph.set(left, [...(graph.get(left) ?? []), { place: right, minutes }]);
    graph.set(right, [...(graph.get(right) ?? []), { place: left, minutes }]);
  }

  const shortest = (source: string) => {
    const times = new Map([[source, 0]]);
    const pending = new Set([source]);
    while (pending.size > 0) {
      let place = '';
      let elapsed = INFINITY;
      for (const candidate of pending) {
        const candidateTime = times.get(candidate) ?? INFINITY;
        if (candidateTime < elapsed) {
          place = candidate;
          elapsed = candidateTime;
        }
      }
      pending.delete(place);
      for (const neighbor of graph.get(place) ?? []) {
        const total = elapsed + neighbor.minutes;
        if (total < (times.get(neighbor.place) ?? INFINITY)) {
          times.set(neighbor.place, total);
          pending.add(neighbor.place);
        }
      }
    }
    return times;
  };

  const places = new Set([snapshot.start, snapshot.goal, ...snapshot.tasks.map((task) => task.place)]);
  return new Map([...places].map((place) => [place, shortest(place)]));
}

function formatTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function handoff(reason: string, tasks: CampusTask[] = []): RoutePlan {
  return { status: 'handoff', reason, stops: [], arrival: null, skipped: tasks.map((task) => task.id), advice: [] };
}

function conflictReason(snapshot: CampusSnapshot, distances: Map<string, Map<string, number>>): string {
  const required = snapshot.tasks.filter((task) => task.required);
  const direct = distances.get(snapshot.start)?.get(snapshot.goal) ?? INFINITY;
  if (direct === INFINITY) {
    return `路网中缺少从${snapshot.start}到${snapshot.goal}的可达路径，请核对步行路段。`;
  }
  if (snapshot.now + direct > snapshot.deadline) {
    return `直接走到${snapshot.goal}也要到 ${formatTime(snapshot.now + direct)}，晚于 ${formatTime(snapshot.deadline)}。请确认到达要求。`;
  }
  for (const task of required) {
    const fromStart = distances.get(snapshot.start)?.get(task.place) ?? INFINITY;
    const toGoal = distances.get(task.place)?.get(snapshot.goal) ?? INFINITY;
    if (fromStart === INFINITY || toGoal === INFINITY) {
      return `缺少经过${task.place}的步行连接，无法核实必办事项“${task.label}”。`;
    }
    const arrival = snapshot.now + fromStart;
    const soonest = Math.max(arrival, task.opens) + resolveNodeQueueMinutes(task, arrival, task.queue) + task.service;
    if (soonest > task.closes) {
      return `“${task.label}”最早 ${formatTime(soonest)} 办完，超过 ${formatTime(task.closes)} 关闭时刻。请确认是否延后。`;
    }
    if (soonest + toGoal > snapshot.deadline) {
      return `仅完成“${task.label}”也要 ${formatTime(soonest + toGoal)} 才到课。请确认该事项或到达要求。`;
    }
  }
  const names = required.map((task) => `${task.label}（${formatTime(task.opens)}–${formatTime(task.closes)}）`).join('、');
  return `必办事项 ${names} 无法兼顾，并在 ${formatTime(snapshot.deadline)} 前到达${snapshot.goal}。请决定调整哪一项。`;
}

function buildAdvice(snapshot: CampusSnapshot, distances: Map<string, Map<string, number>>, stops: PlannedStop[], skipped: string[]): string[] {
  const tasks = new Map(snapshot.tasks.map((task) => [task.id, task]));
  let nextPlace = snapshot.goal;
  let latestArrival = snapshot.deadline;
  const advice: string[] = [];
  for (const stop of [...stops].reverse()) {
    const task = tasks.get(stop.id)!;
    const walk = distances.get(task.place)?.get(nextPlace) ?? INFINITY;
    const latestEnd = Math.min(task.closes, latestArrival - walk);
    const latestBegin = latestEnd - task.service;
    advice.unshift(`${task.label}：最晚 ${formatTime(latestBegin)} 开始办理，${formatTime(latestEnd)} 办完离开。`);
    latestArrival = latestBegin - task.queue;
    nextPlace = task.place;
  }
  const leave = latestArrival - (distances.get(snapshot.start)?.get(nextPlace) ?? INFINITY);
  for (const id of skipped) {
    const task = tasks.get(id)!;
    if (task.place === snapshot.start) {
      const latestBegin = Math.min(leave, task.closes) - task.service;
      advice.push(`建议推迟${task.label}。从${snapshot.start}最晚 ${formatTime(leave)} 离开；如要办理，最晚 ${formatTime(latestBegin)} 开始，预计需排队 ${task.queue} 分钟。`);
    } else {
      advice.push(`本次暂缓${task.label}，优先满足已选事项及到课时限。`);
    }
  }
  return advice;
}

export function plan(snapshot: CampusSnapshot): RoutePlan {
  let distances: Map<string, Map<string, number>>;
  try {
    distances = readSnapshot(snapshot);
  } catch (error) {
    return handoff(error instanceof Error ? error.message : '请核对行程信息。');
  }

  const required = new Set(snapshot.tasks.filter((task) => task.required).map((task) => task.id));
  let bestScore: [number, number, number] | null = null;
  let bestStops: PlannedStop[] = [];
  let bestArrival: number | null = null;
  const earliest = new Map<string, number>();

  const search = (place: string, minute: number, done: Set<string>, stops: PlannedStop[], priority: number) => {
    const key = `${place}|${[...done].sort().join(',')}`;
    if (minute >= (earliest.get(key) ?? INFINITY)) return;
    earliest.set(key, minute);
    const arrival = minute + (distances.get(place)?.get(snapshot.goal) ?? INFINITY);
    if (arrival > snapshot.deadline) return;
    if ([...required].every((id) => done.has(id))) {
      const score: [number, number, number] = [priority, done.size, -arrival];
      if (!bestScore || score.some((value, index) => value !== bestScore![index] && value > bestScore![index]
        && score.slice(0, index).every((prior, priorIndex) => prior === bestScore![priorIndex]))) {
        bestScore = score;
        bestStops = stops;
        bestArrival = arrival;
      }
    }
    for (const task of snapshot.tasks) {
      if (done.has(task.id)) continue;
      const walk = distances.get(place)?.get(task.place) ?? INFINITY;
      const at = minute + walk;
      const begin = Math.max(at, task.opens) + resolveNodeQueueMinutes(task, at, task.queue);
      const end = begin + task.service;
      if (end <= task.closes) {
        const stop = { id: task.id, place: task.place, arrival: at, begin, end };
        search(task.place, end, new Set([...done, task.id]), [...stops, stop], priority + (task.required ? 0 : task.priority));
      }
    }
  };

  search(snapshot.start, snapshot.now, new Set(), [], 0);
  if (!bestScore) return handoff(conflictReason(snapshot, distances), snapshot.tasks);
  const selected = new Set(bestStops.map((stop) => stop.id));
  const skipped = snapshot.tasks.filter((task) => !selected.has(task.id)).map((task) => task.id);
  return {
    status: 'ok',
    reason: '可按预计耗时完成所选事项并准时到达。',
    stops: bestStops,
    arrival: bestArrival,
    skipped,
    advice: buildAdvice(snapshot, distances, bestStops, skipped),
  };
}

function requiredTasksFit(snapshot: CampusSnapshot, distances: Map<string, Map<string, number>>): boolean {
  const tasks = snapshot.tasks.filter((task) => task.required);
  const visit = (place: string, minute: number, remaining: CampusTask[]): boolean => {
    if (remaining.length === 0) {
      return minute + (distances.get(place)?.get(snapshot.goal) ?? INFINITY) <= snapshot.deadline;
    }
    return remaining.some((task) => {
      const arrival = minute + (distances.get(place)?.get(task.place) ?? INFINITY);
      const end = Math.max(arrival, task.opens) + resolveNodeQueueMinutes(task, arrival, task.queue) + task.service;
      return end <= Math.min(task.closes, snapshot.deadline)
        && visit(task.place, end, remaining.filter((candidate) => candidate.id !== task.id));
    });
  };
  return visit(snapshot.start, snapshot.now, tasks);
}

export function audit(snapshot: CampusSnapshot, candidate: RoutePlan): string[] {
  if (!candidate || !['ok', 'handoff'].includes(candidate.status)) return ['候选缺少合法状态。'];
  let distances: Map<string, Map<string, number>>;
  try {
    distances = readSnapshot(snapshot);
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    if (candidate.status === 'handoff' && candidate.reason === reason) {
      return candidate.arrival === null && candidate.stops.length === 0 ? [] : ['请明确接管原因，并清除不可交付的时间表。'];
    }
    return [reason];
  }
  if (candidate.status === 'handoff') {
    if (requiredTasksFit(snapshot, distances)) return ['复核发现一条满足必办事项与到达时限的路线，请重新规划。'];
    if (!candidate.reason || candidate.arrival !== null || candidate.stops.length !== 0) return ['请明确接管原因，并清除不可交付的时间表。'];
    return [];
  }
  if (!Array.isArray(candidate.stops)) return ['缺少候选站点列表。'];
  const tasks = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const seen = new Set<string>();
  const errors: string[] = [];
  let place = snapshot.start;
  let minute = snapshot.now;
  for (const stop of candidate.stops) {
    const task = tasks.get(stop.id);
    if (!task) return ['候选包含无法识别的事项。'];
    if (seen.has(task.id)) return [`“${task.label}”被重复安排。`];
    seen.add(task.id);
    if (stop.place !== task.place) return [`“${task.label}”的地点与资料不符。`];
    const walk = distances.get(place)?.get(task.place) ?? INFINITY;
    if (walk === INFINITY) return [`缺少从${place}到${task.place}的有效步行连接。`];
    const arrival = minute + walk;
    const queue = resolveNodeQueueMinutes(task, arrival, task.queue);
    const begin = Math.max(arrival, task.opens) + queue;
    const end = begin + task.service;
    if (stop.arrival !== arrival || stop.begin !== begin || stop.end !== end) {
      errors.push(`“${task.label}”时间不符；计入步行、开门、排队 ${queue} 分钟和办理后，应 ${formatTime(arrival)} 到达、${formatTime(begin)} 开始、${formatTime(end)} 办完。`);
    }
    if (end > task.closes) errors.push(`“${task.label}”预计 ${formatTime(end)} 办完，超过 ${formatTime(task.closes)} 关闭时刻。`);
    place = task.place;
    minute = end;
  }
  const omitted = [...tasks.keys()].filter((id) => !seen.has(id));
  const missing = omitted.map((id) => tasks.get(id)!).filter((task) => task.required).map((task) => task.label);
  if (missing.length > 0) errors.push(`漏掉必办事项：${missing.join('、')}`);
  if (!Array.isArray(candidate.skipped) || [...candidate.skipped].sort().join(',') !== [...omitted].sort().join(',')) {
    errors.push('暂缓清单与实际行程不一致。');
  }
  const final = minute + (distances.get(place)?.get(snapshot.goal) ?? INFINITY);
  if (final === INFINITY) {
    errors.push('末站到教室缺少有效步行连接。');
  } else {
    if (candidate.arrival !== final) errors.push(`终点到达时刻应为 ${formatTime(final)}。`);
    if (final > snapshot.deadline) errors.push(`预计 ${formatTime(final)} 到达，晚于要求 ${formatTime(snapshot.deadline)}。`);
  }
  return errors;
}

export function routeMetrics(snapshot: CampusSnapshot, result: RoutePlan): RouteMetrics {
  const classTime = snapshot.class_time ?? snapshot.deadline;
  const requiredLead = snapshot.buffer ?? Math.max(0, classTime - snapshot.deadline);
  const arrival = result.status === 'ok' ? result.arrival : null;
  if (!Number.isInteger(arrival)) {
    return {
      estimated_arrival: null,
      latest_arrival: snapshot.deadline,
      adjustable_minutes: null,
      actual_class_early_minutes: null,
      required_lead_minutes: requiredLead,
    };
  }
  return {
    estimated_arrival: arrival,
    latest_arrival: snapshot.deadline,
    adjustable_minutes: Math.max(0, snapshot.deadline - arrival!),
    actual_class_early_minutes: Math.max(0, classTime - arrival!),
    required_lead_minutes: requiredLead,
  };
}
