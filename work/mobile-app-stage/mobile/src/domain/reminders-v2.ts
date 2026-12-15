/**
 * 《时隙协议 SLOTGRID》阶段 3 纯领域模块：本机离线定时提醒计划生成器
 * 覆盖三类高频校园提醒（全确定性、零云端依赖）：
 * 1. 课前撤离提醒（出发时刻前 5 分钟，自动扣除跨楼通勤与个人提前量，停课自动跳过）
 * 2. 在途行程截止提醒（最晚到达前 5 分钟）
 * 3. 硬 DDL 事件预警（截止前 60 分钟与 15 分钟）
 */

import type { CampusCourse } from './campus-presets.ts';
import { computeShortestPathV2 } from './campus-v2.ts';
import type {
  ActiveTripExecution,
  CampusProfileV2,
  DayOverride,
  MobilityProfile,
  UnifiedEvent,
} from './contracts.ts';
import { applyDayOverridesToCourses, courseKeyOf } from './slots-v2.ts';

export type OfflineReminderKind = 'depart_before_class' | 'trip_deadline' | 'hard_ddl';

export type OfflineReminder = {
  id: string;
  kind: OfflineReminderKind;
  triggerAtIso: string;
  title: string;
  body: string;
  targetId: string;
};

function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function dateAtMinute(baseDate: Date, minuteOfDay: number): Date {
  const next = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate(), 0, 0, 0, 0);
  next.setMinutes(minuteOfDay);
  return next;
}

function findNodeIdByPlace(campus: CampusProfileV2, place: string): string | null {
  const key = place.trim().toLowerCase();
  if (!key) return null;
  const hit = campus.nodes.find((node) => node.name.trim().toLowerCase() === key
    || node.code.trim().toLowerCase() === key
    || node.aliases.some((alias) => alias.trim().toLowerCase() === key));
  return hit?.id ?? null;
}

export function buildOfflineReminderPlan(params: {
  courses: readonly CampusCourse[];
  dayOverrides: readonly DayOverride[];
  events: readonly UnifiedEvent[];
  activeTripExec: ActiveTripExecution | null;
  campus: CampusProfileV2;
  mobility: MobilityProfile;
  bufferMin: number;
  nowDate?: Date;
  leadMinutes?: number;
}): OfflineReminder[] {
  const now = params.nowDate ? new Date(params.nowDate) : new Date();
  const nowMs = now.getTime();
  const horizonMs = nowMs + 24 * 60 * 60 * 1000;
  const leadMin = Math.max(1, Math.min(30, Math.round(params.leadMinutes ?? 5)));
  const reminders: OfflineReminder[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: OfflineReminder) => {
    const triggerMs = Date.parse(item.triggerAtIso);
    if (!Number.isFinite(triggerMs) || triggerMs <= nowMs || triggerMs > horizonMs) return;
    if (seen.has(item.id)) return;
    seen.add(item.id);
    reminders.push(item);
  };

  // 1. 未来 24 小时内的线下/线上课程课前撤离提醒（跳过 cancel 单日停课）
  for (let offset = 0; offset <= 1; offset += 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    const isoDate = formatLocalDate(day);
    const effective = applyDayOverridesToCourses(params.courses, isoDate, params.dayOverrides)
      .sort((a, b) => a.time - b.time);

    let prevNodeId = params.campus.defaultStartNodeId;
    for (const course of effective) {
      const targetNodeId = course.delivery === 'online' ? null : findNodeIdByPlace(params.campus, course.place);
      let commuteMin = 0;
      if (targetNodeId && prevNodeId && targetNodeId !== prevNodeId) {
        const route = computeShortestPathV2(params.campus, prevNodeId, targetNodeId, params.mobility);
        if (route) commuteMin = route.minutes;
      }
      const departMin = course.time - commuteMin - Math.max(0, params.bufferMin);
      const triggerMin = departMin - leadMin;
      const triggerDate = dateAtMinute(day, triggerMin);
      const title = course.delivery === 'online'
        ? `即将线上开课 · ${course.title ?? '课程'}`
        : `准备出发前往 ${course.place}`;
      const body = course.delivery === 'online'
        ? `${course.title ?? '课程'} 将于 ${String(Math.floor(course.time / 60)).padStart(2, '0')}:${String(course.time % 60).padStart(2, '0')} 开始，请提前进入线上课堂。`
        : `${course.title ?? '课程'} · 预计${params.mobility.name} ${commuteMin} 分钟 + 提前量 ${params.bufferMin} 分钟，建议 ${leadMin} 分钟后出发。`;

      pushUnique({
        id: `rem-class-${isoDate}-${courseKeyOf(course)}`,
        kind: 'depart_before_class',
        triggerAtIso: triggerDate.toISOString(),
        title,
        body,
        targetId: courseKeyOf(course),
      });

      if (targetNodeId) prevNodeId = targetNodeId;
    }
  }

  // 2. 当前活动两拍行程的截止余量提醒
  const exec = params.activeTripExec;
  if (exec && (exec.phase === 'travel' || exec.phase === 'handle' || exec.phase === 'finish')) {
    const triggerDate = dateAtMinute(now, exec.snapshot.deadline - leadMin);
    pushUnique({
      id: `rem-trip-${exec.tripId}-deadline`,
      kind: 'trip_deadline',
      triggerAtIso: triggerDate.toISOString(),
      title: `行程截止倒计时 ${leadMin} 分钟`,
      body: `目标终点 ${exec.snapshot.goal}，请及时核对当前站点并准备前往教室。`,
      targetId: exec.tripId,
    });
  }

  // 3. 硬 DDL 事件预警（截止前 60 分钟与 15 分钟）
  for (const event of params.events) {
    if (event.completed || event.category !== 'ddl' || !event.deadlineIso) continue;
    const deadlineMs = Date.parse(event.deadlineIso);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= nowMs) continue;
    for (const beforeMin of [60, 15]) {
      const triggerMs = deadlineMs - beforeMin * 60 * 1000;
      pushUnique({
        id: `rem-ddl-${event.id}-${beforeMin}m`,
        kind: 'hard_ddl',
        triggerAtIso: new Date(triggerMs).toISOString(),
        title: `硬 DDL 预警（剩 ${beforeMin} 分钟）`,
        body: `${event.title}${event.placeName ? ` · ${event.placeName}` : ''} 即将到达截止红线。`,
        targetId: event.id,
      });
    }
  }

  reminders.sort((a, b) => a.triggerAtIso.localeCompare(b.triggerAtIso));
  return reminders;
}
