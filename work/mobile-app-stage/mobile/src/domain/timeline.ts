import type { CampusSnapshot, RoutePlan, RouteSegment } from './types';

function segment(kind: RouteSegment['kind'], title: string, place: string, start: number, end: number): RouteSegment | null {
  if (end <= start) return null;
  return { kind, title, place, start, end, minutes: end - start };
}

export function buildTimeline(snapshot: CampusSnapshot, result: RoutePlan): RouteSegment[] {
  if (result.status !== 'ok' || result.arrival === null) return [];
  const tasks = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const segments: RouteSegment[] = [];
  let current = snapshot.now;
  for (const stop of result.stops) {
    const task = tasks.get(stop.id)!;
    const walk = segment('walk', `步行到${task.place}`, task.place, current, stop.arrival);
    if (walk) segments.push(walk);
    const openTime = Math.max(stop.arrival, task.opens);
    const wait = segment('wait', '等待开放', task.place, stop.arrival, openTime);
    if (wait) segments.push(wait);
    const queue = segment('queue', '排队等待', task.place, openTime, stop.begin);
    if (queue) segments.push(queue);
    const kind = task.kind === 'learning' ? 'learning' : 'errand';
    segments.push(segment(kind, task.label, task.place, stop.begin, stop.end)!);
    current = stop.end;
  }
  const walk = segment('walk', `步行到${snapshot.goal}`, snapshot.goal, current, result.arrival);
  if (walk) segments.push(walk);
  const adjustable = segment('buffer', '可调整余量', snapshot.goal, result.arrival, snapshot.deadline);
  if (adjustable) segments.push(adjustable);
  const classTime = snapshot.class_time ?? snapshot.deadline;
  const lead = segment('buffer', '要求提前量', snapshot.goal, snapshot.deadline, classTime);
  if (lead) segments.push(lead);
  return segments;
}
