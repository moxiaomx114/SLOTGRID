import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type ViewInstance,
} from 'react-native';

import type { ScheduledBlock, UnifiedEvent } from '@/src/domain/contracts';
import type { EffectiveDayCourse, DayGapSlot, GapSegment } from '@/src/domain/slots-v2';
import { computeGapFreeSegments } from '@/src/domain/slots-v2';
import { formatClock } from '@/src/domain/time';
import { useAppState, useThemeTokens } from '@/src/state/app-state';
import { triggerHaptic } from './motion';
import type { ThemeTokens } from './theme';

type SchedulerItem =
  | { kind: 'course'; minute: number; key: string; course: EffectiveDayCourse }
  | { kind: 'gap'; minute: number; key: string; gap: DayGapSlot; segment: GapSegment }
  | { kind: 'block'; minute: number; key: string; block: ScheduledBlock; event: UnifiedEvent }
  | { kind: 'bumped'; minute: number; key: string; block: ScheduledBlock; event: UnifiedEvent };

type GapTarget = { key: string; gap: DayGapSlot; segment: GapSegment };
type TouchOrigin = { eventId: string; pageX: number; pageY: number; moved: boolean };
type DragGhost = { eventId: string; pageX: number; pageY: number };
type GapLayout = { x: number; y: number; width: number; height: number };

const CATEGORY_LABELS: Record<UnifiedEvent['category'], string> = {
  cycle: '周期任务',
  ddl: '硬 DDL',
  fixed: '固定预约',
  habit: '习惯打卡',
  errand: '顺路事务',
};

type CategoryColor = 'catCycle' | 'catDdl' | 'catFixed' | 'catHabit' | 'catErrand';

const CATEGORY_COLORS: Record<UnifiedEvent['category'], CategoryColor> = {
  cycle: 'catCycle',
  ddl: 'catDdl',
  fixed: 'catFixed',
  habit: 'catHabit',
  errand: 'catErrand',
};

export function BlockScheduler({
  date,
  courses,
  gaps,
  events,
  blocks,
  onCoursePress,
}: {
  date: string;
  courses: EffectiveDayCourse[];
  gaps: DayGapSlot[];
  events: UnifiedEvent[];
  blocks: ScheduledBlock[];
  onCoursePress: (course: EffectiveDayCourse) => void;
}) {
  const theme = useThemeTokens();
  const styles = makeStyles(theme);
  const state = useAppState();
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [dragGhost, setDragGhost] = useState<DragGhost | null>(null);
  const [hoveredGapKey, setHoveredGapKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const [localNow, setLocalNow] = useState(() => new Date());
  const hostRef = useRef<ViewInstance>(null);
  const touchOriginRef = useRef<TouchOrigin | null>(null);
  const suppressNextBlockPressRef = useRef(false);
  const gapRefs = useRef(new Map<string, ViewInstance>());
  const gapLayouts = useRef(new Map<string, GapLayout>());
  const gapMeasurementRef = useRef<Promise<Map<string, GapLayout>> | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setLocalNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const dateParts = date.split('-').map(Number);
  const selectedDay = new Date(dateParts[0], dateParts[1] - 1, dateParts[2]);
  const dateMatchesToday = selectedDay.getFullYear() === localNow.getFullYear()
    && selectedDay.getMonth() === localNow.getMonth()
    && selectedDay.getDate() === localNow.getDate();
  const currentMinute = dateMatchesToday ? localNow.getHours() * 60 + localNow.getMinutes() : null;

  const eventById = useMemo(() => new Map(events.map((event) => [event.id, event])), [events]);
  const remainingByEvent = useMemo(() => {
    const scheduled = new Map<string, number>();
    for (const block of blocks) {
      if (block.status === 'bumped') continue;
      scheduled.set(block.eventId, (scheduled.get(block.eventId) ?? 0) + Math.max(0, block.endMin - block.startMin));
    }
    return new Map(events.map((event) => [event.id, Math.max(0, event.durationMin - (scheduled.get(event.id) ?? 0))]));
  }, [blocks, events]);

  const dayGaps = useMemo(() => gaps.filter((gap) => gap.date === date), [date, gaps]);
  const dayBlocks = useMemo(() => blocks.filter((block) => block.date === date), [blocks, date]);
  const items = useMemo(() => {
    const timelineItems: SchedulerItem[] = courses
      .filter((course) => Number.isFinite(course.time) && Number.isFinite(course.end_time) && (course.end_time ?? 0) > course.time)
      .map((course, index) => ({ kind: 'course', minute: course.time, key: `course-${course.id ?? course.title ?? index}-${index}`, course }));

    for (const gap of dayGaps) {
      const freeSegments = computeGapFreeSegments(gap, dayBlocks);
      freeSegments.forEach((segment, index) => timelineItems.push({
        kind: 'gap',
        minute: segment.startMin,
        key: `${gap.id}:${segment.startMin}:${segment.endMin}:${index}`,
        gap,
        segment,
      }));
    }

    for (const block of dayBlocks) {
      const event = eventById.get(block.eventId);
      if (!event) continue;
      if (block.status === 'bumped') {
        timelineItems.push({ kind: 'bumped', minute: block.startMin, key: `bumped-${block.id}`, block, event });
      } else {
        timelineItems.push({ kind: 'block', minute: block.startMin, key: `block-${block.id}`, block, event });
      }
    }

    return timelineItems.sort((first, second) => first.minute - second.minute
      || first.key.localeCompare(second.key));
  }, [courses, dayBlocks, dayGaps, eventById]);

  const eventRemaining = (eventId: string) => remainingByEvent.get(eventId) ?? 0;
  const trayEvents = events.filter((event) => !event.completed && eventRemaining(event.id) > 0);

  const measureGapTargets = useCallback((): Promise<Map<string, GapLayout>> => {
    if (gapLayouts.current.size > 0) return Promise.resolve(gapLayouts.current);
    if (gapMeasurementRef.current) return gapMeasurementRef.current;
    const measurement = Promise.all([...gapRefs.current.entries()].map(([key, ref]) => new Promise<[string, GapLayout | null]>((resolve) => {
      ref.measureInWindow((x, y, width, height) => resolve([key, { x, y, width, height }]));
    }))).then((measurements) => {
      const nextLayouts = new Map<string, GapLayout>();
      for (const [key, layout] of measurements) if (layout) nextLayouts.set(key, layout);
      gapLayouts.current = nextLayouts;
      return nextLayouts;
    }).finally(() => { gapMeasurementRef.current = null; });
    gapMeasurementRef.current = measurement;
    return measurement;
  }, []);

  const findHoveredTarget = useCallback(async (pageX: number, pageY: number): Promise<GapTarget | null> => {
    const layouts = await measureGapTargets();
    for (const gap of dayGaps) {
      const freeSegments = computeGapFreeSegments(gap, dayBlocks);
      for (const [index, segment] of freeSegments.entries()) {
        const key = `${gap.id}:${segment.startMin}:${segment.endMin}:${index}`;
        const layout = layouts.get(key);
        if (layout && pageX >= layout.x && pageX <= layout.x + layout.width && pageY >= layout.y && pageY <= layout.y + layout.height) {
          return { key, gap, segment };
        }
      }
    }
    return null;
  }, [dayBlocks, dayGaps, measureGapTargets]);

  const startPlacement = useCallback(async (eventId: string, gap: DayGapSlot, segment: GapSegment, preferredStartMin: number) => {
    const event = eventById.get(eventId);
    if (!event) return;
    const remainingMin = eventRemaining(eventId);
    if (remainingMin <= 0) return;
    const clampedToNow = currentMinute !== null && preferredStartMin < currentMinute;
    const localPreferredStartMin = clampedToNow ? Math.ceil(currentMinute / 15) * 15 : preferredStartMin;
    const availableMin = Math.max(0, segment.endMin - localPreferredStartMin);
    if (availableMin < 15) {
      setFeedback('空窗至少需要 15 分钟。');
      triggerHaptic('warn', state.prefsV2.haptic);
      return;
    }

    const autoSplit = availableMin < remainingMin;
    setFeedback(autoSplit ? '空窗较短，正在拆分积木…' : '');
    triggerHaptic('confirm', state.prefsV2.haptic);
    try {
      const result = await state.placeBlockInGapV2(event, gap, {
        preferredStartMin: localPreferredStartMin,
        autoSplit,
      });
      if (result.placedBlocks.length === 0) {
        setFeedback(availableMin < remainingMin ? '此处没有可放置的 15 分钟刻度。' : '剩余时间已被当前时间或已有安排占用。');
        triggerHaptic('warn', state.prefsV2.haptic);
        return;
      }
      setSelectedEventId(null);
      const placedMin = result.placedBlocks.reduce((sum, block) => sum + block.endMin - block.startMin, 0);
      setFeedback(result.remainingMin > 0 ? `已安排 ${placedMin} 分钟 · 剩余 ${result.remainingMin} 分钟` : `已安排 ${placedMin} 分钟`);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : '积木安排失败。');
      triggerHaptic('warn', state.prefsV2.haptic);
    }
  }, [currentMinute, eventById, eventRemaining, state]);

  const preferredStartForDrop = (pageY: number, layout: GapLayout, segment: GapSegment): number => {
    const firstTick = Math.ceil(segment.startMin / 15) * 15;
    const lastTick = Math.floor((segment.endMin - 15) / 15) * 15;
    if (lastTick < firstTick) return segment.startMin;
    const ratio = Math.max(0, Math.min(1, (pageY - layout.y) / Math.max(1, layout.height)));
    const estimatedMinute = segment.startMin + ratio * (segment.endMin - segment.startMin);
    const nearestTick = Math.round(estimatedMinute / 15) * 15;
    return Math.max(firstTick, Math.min(lastTick, nearestTick));
  };

  const finishDrag = useCallback(async (eventId: string, pageX: number, pageY: number) => {
    const target = await findHoveredTarget(pageX, pageY);
    if (!target) {
      setFeedback('把积木拖到虚线空窗中，或点按空窗放置。');
      return;
    }
    const layout = gapLayouts.current.get(target.key);
    const preferredStart = layout ? preferredStartForDrop(pageY, layout, target.segment) : target.segment.startMin;
    await startPlacement(eventId, target.gap, target.segment, preferredStart);
  }, [findHoveredTarget, startPlacement]);

  const onBlockTouchStart = (eventId: string, event: GestureResponderEvent) => {
    suppressNextBlockPressRef.current = false;
    touchOriginRef.current = {
      eventId,
      pageX: event.nativeEvent.pageX,
      pageY: event.nativeEvent.pageY,
      moved: false,
    };
  };

  const onBlockMoveCapture = (eventId: string, event: GestureResponderEvent) => {
    const origin = touchOriginRef.current;
    if (!origin || origin.eventId !== eventId) return false;
    const pageX = event.nativeEvent.pageX;
    const pageY = event.nativeEvent.pageY;
    const moved = Math.hypot(pageX - origin.pageX, pageY - origin.pageY) >= 7;
    if (!moved) return false;
    origin.moved = true;
    setSelectedEventId(eventId);
    setDragGhost({ eventId, pageX, pageY });
    const host = hostRef.current;
    host?.measureInWindow((x, y) => {
      setDragGhost((current) => current?.eventId === eventId ? { ...current, pageX: pageX - x, pageY: pageY - y - 34 } : current);
    });
    void findHoveredTarget(pageX, pageY).then((target) => setHoveredGapKey(target?.key ?? null));
    return true;
  };

  const onBlockMove = (eventId: string, event: GestureResponderEvent) => {
    const origin = touchOriginRef.current;
    if (!origin?.moved || origin.eventId !== eventId) return;
    const pageX = event.nativeEvent.pageX;
    const pageY = event.nativeEvent.pageY;
    hostRef.current?.measureInWindow((x, y) => setDragGhost({ eventId, pageX: pageX - x, pageY: pageY - y - 34 }));
    void findHoveredTarget(pageX, pageY).then((target) => setHoveredGapKey(target?.key ?? null));
  };

  const onBlockRelease = (eventId: string, event: GestureResponderEvent) => {
    const origin = touchOriginRef.current;
    touchOriginRef.current = null;
    setDragGhost(null);
    setHoveredGapKey(null);
    if (!origin?.moved || origin.eventId !== eventId) return;
    suppressNextBlockPressRef.current = true;
    void finishDrag(eventId, event.nativeEvent.pageX, event.nativeEvent.pageY);
  };

  const placeAtSegmentStart = (gap: DayGapSlot, segment: GapSegment) => {
    if (!selectedEventId) {
      setFeedback('先点选一块待排积木，或直接拖入空窗。');
      triggerHaptic('tap', state.prefsV2.haptic);
      return;
    }
    void startPlacement(selectedEventId, gap, segment, segment.startMin);
  };

  const removeBlock = async (blockId: string) => {
    try {
      await state.removeScheduledBlockV2(blockId);
      setFeedback('积木已退回待排区。');
      triggerHaptic('tap', state.prefsV2.haptic);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : '退回积木失败。');
      triggerHaptic('warn', state.prefsV2.haptic);
    }
  };

  const timelineBody = (
    <ScrollView
      style={styles.timeline}
      contentContainerStyle={styles.timelineContent}
      showsVerticalScrollIndicator={false}
      nestedScrollEnabled
      scrollEventThrottle={32}
      onScroll={() => { gapLayouts.current.clear(); }}
    >
      {items.map((item) => {
        if (item.kind === 'course') {
          const course = item.course;
          const endMin = course.end_time ?? course.time;
          return <Pressable
            key={item.key}
            accessibilityRole="button"
            accessibilityLabel={`${formatClock(course.time)} to ${formatClock(endMin)}, ${course.title ?? course.place}`}
            onPress={() => { triggerHaptic('tap', state.prefsV2.haptic); onCoursePress(course); }}
            style={({ pressed }) => [styles.courseCard, pressed && styles.pressed]}
          >
            <View style={[styles.courseRail, { backgroundColor: theme.ink }]} />
            <View style={styles.cardTimes}><Text style={styles.timeText}>{formatClock(course.time)}</Text><Text style={styles.endTimeText}>{formatClock(endMin)}</Text></View>
            <View style={styles.cardCopy}><Text numberOfLines={1} style={styles.courseTitle}>{course.title || course.place}</Text><Text numberOfLines={1} style={styles.cardSubtext}>{course.room || course.place}{course.delivery === 'online' ? ' · 线上' : ''}</Text></View>
            <Text style={styles.chevron}>›</Text>
          </Pressable>;
        }

        if (item.kind === 'gap') {
          const durationMin = item.segment.endMin - item.segment.startMin;
          const height = Math.max(62, durationMin * 0.9);
          const ticks: number[] = [];
          for (let minute = Math.ceil(item.segment.startMin / 15) * 15; minute < item.segment.endMin; minute += 15) ticks.push(minute);
          return <View
            key={item.key}
            ref={(node) => {
              if (node) gapRefs.current.set(item.key, node);
              else gapRefs.current.delete(item.key);
            }}
            onLayout={(event) => {
              gapLayouts.current.clear();
              gapLayouts.current.set(item.key, { x: 0, y: event.nativeEvent.layout.y, width: event.nativeEvent.layout.width, height: event.nativeEvent.layout.height });
            }}
            style={[styles.gapWrap, { height }, hoveredGapKey === item.key && styles.gapHovered]}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Free window ${formatClock(item.segment.startMin)} to ${formatClock(item.segment.endMin)}, ${durationMin} minutes`}
              onPress={() => placeAtSegmentStart(item.gap, item.segment)}
              style={styles.gapButton}
            >
              <View style={styles.gapMeta}>
                <View><Text style={styles.gapDuration}>+{durationMin} 分</Text><Text style={styles.gapTime}>{formatClock(item.segment.startMin)} — {formatClock(item.segment.endMin)}</Text></View>
                <Text style={styles.gapAction}>{selectedEventId ? '＋ 放置积木' : '可用空窗'}</Text>
              </View>
              <View style={styles.tickRail}>{ticks.map((minute) => <View key={minute} style={styles.tickRow}><View style={styles.tickMark} /><Text style={styles.tickLabel}>{formatClock(minute)}</Text></View>)}</View>
            </Pressable>
          </View>;
        }

        const eventColor = theme[CATEGORY_COLORS[item.event.category]];
        if (item.kind === 'bumped') {
          return <View key={item.key} style={[styles.bumpedCard, { borderLeftColor: theme.amber }]}>
            <Text style={[styles.bumpedTime, { color: theme.amber }]}>{formatClock(item.block.startMin)}</Text>
            <View style={styles.cardCopy}><Text style={[styles.bumpedTitle, { color: theme.ink }]}>{item.event.title}</Text><Text style={[styles.cardSubtext, { color: theme.amber }]}>⚠ 已被突发安排挤出 · 请重新排程</Text></View>
          </View>;
        }

        const durationMin = item.block.endMin - item.block.startMin;
        return <View key={item.key} style={[styles.placedCard, { borderLeftColor: eventColor, backgroundColor: theme.panel }]}>
          <View style={styles.cardTimes}><Text style={styles.timeText}>{formatClock(item.block.startMin)}</Text><Text style={styles.endTimeText}>{formatClock(item.block.endMin)}</Text></View>
          <View style={styles.cardCopy}><Text numberOfLines={1} style={[styles.placedTitle, { color: theme.ink }]}>{item.event.title}<Text style={[styles.partMark, { color: eventColor }]}>{item.block.partTotal > 1 ? ` (${item.block.partIndex}/${item.block.partTotal})` : ''}</Text></Text><Text style={[styles.cardSubtext, { color: theme.muted }]}>{durationMin} 分 · {CATEGORY_LABELS[item.event.category]}</Text></View>
          <Pressable accessibilityRole="button" accessibilityLabel={`退回 ${item.event.title}`} hitSlop={8} onPress={() => void removeBlock(item.block.id)} style={styles.removeButton}><Text style={[styles.removeMark, { color: theme.ink }]}>×</Text></Pressable>
          <View pointerEvents="none" style={[styles.chamfer, { borderTopColor: theme.paper }]} />
        </View>;
      })}
      {items.length === 0 ? <View style={styles.emptyTimeline}><Text style={styles.emptyTitle}>尚无今日安排</Text><Text style={styles.cardSubtext}>课程与可用空窗会显示在这里。</Text></View> : null}
    </ScrollView>
  );

  return <View ref={hostRef} style={styles.scheduler}>
    <View style={styles.timelinePane}>
      <View style={styles.paneHeader}>
        <Text style={styles.paneTitle}>时间轴</Text>
        <Text style={styles.paneDetail}>{currentMinute === null ? date : `现在 ${formatClock(currentMinute)}`}</Text>
      </View>
      {timelineBody}
    </View>

    <View style={styles.trayPane}>
      <View style={styles.trayHeader}>
        <View><Text style={styles.paneTitle}>待排积木</Text><Text style={styles.paneDetail}>点选后轻点空窗，或拖入排程</Text></View>
        <Text style={styles.trayCount}>{String(trayEvents.length).padStart(2, '0')}</Text>
      </View>
      {feedback ? <Text numberOfLines={1} style={[styles.feedback, feedback.includes('拆分') || feedback.includes('剩余')
        ? { color: theme.onSignal, backgroundColor: theme.signal }
        : { color: feedback.includes('失败') || feedback.includes('占用') ? theme.amber : theme.muted }]}>{feedback}</Text> : null}
      <ScrollView horizontal style={styles.trayScroll} contentContainerStyle={styles.trayContent} showsHorizontalScrollIndicator={false}>
        {trayEvents.map((event) => {
          const remainingMin = eventRemaining(event.id);
          const progress = Math.max(0, Math.min(1, remainingMin / Math.max(1, event.durationMin)));
          const eventColor = theme[CATEGORY_COLORS[event.category]];
          const selected = selectedEventId === event.id;
          return <View
            key={event.id}
            onTouchStart={(touch) => onBlockTouchStart(event.id, touch)}
            onMoveShouldSetResponderCapture={(gesture) => onBlockMoveCapture(event.id, gesture)}
            onResponderMove={(gesture) => onBlockMove(event.id, gesture)}
            onResponderRelease={(gesture) => onBlockRelease(event.id, gesture)}
            onResponderTerminate={() => { touchOriginRef.current = null; setDragGhost(null); setHoveredGapKey(null); }}
            onResponderTerminationRequest={() => false}
            style={[
              styles.blockCard,
              { borderLeftColor: eventColor, backgroundColor: theme.panel },
              selected && { borderColor: theme.signal, backgroundColor: theme.recess },
            ]}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected }}
              accessibilityLabel={`${event.title}, ${remainingMin} minutes remaining, ${CATEGORY_LABELS[event.category]}`}
              onPress={() => {
                if (suppressNextBlockPressRef.current) {
                  suppressNextBlockPressRef.current = false;
                  return;
                }
                setSelectedEventId(selected ? null : event.id);
                setFeedback(selected ? '' : `已选中「${event.title}」，点按空窗即可放置。`);
                triggerHaptic('tap', state.prefsV2.haptic);
              }}
              style={styles.blockPressable}
            >
              <View style={styles.blockMeta}><Text numberOfLines={1} style={[styles.blockCategory, { color: eventColor }]}>{CATEGORY_LABELS[event.category]}</Text><Text style={styles.durationText}>{remainingMin} 分</Text></View>
              <Text numberOfLines={2} style={[styles.blockTitle, { color: theme.ink }]}>{event.title}</Text>
              <View style={[styles.durationTrack, { backgroundColor: theme.recess }]}><View style={[styles.durationFill, { width: `${progress * 100}%`, backgroundColor: eventColor }]} /></View>
              <View style={styles.blockFoot}><Text style={styles.remainingText}>{remainingMin < event.durationMin ? `剩余 · ${remainingMin}/${event.durationMin} 分` : `计划 · ${event.durationMin} 分`}</Text><Text style={[styles.grip, { color: theme.muted }]}>⋮⋮</Text></View>
            </Pressable>
            <View pointerEvents="none" style={[styles.chamfer, { borderTopColor: theme.paper }]} />
          </View>;
        })}
        {trayEvents.length === 0 ? <View style={styles.emptyTray}><Text style={styles.emptyTitle}>待排区为空</Text><Text style={styles.cardSubtext}>尚有时长的事件会出现在这里。</Text></View> : null}
      </ScrollView>
    </View>

    {dragGhost ? <View pointerEvents="none" style={styles.dragLayer}>
      <View style={[styles.dragGhost, { left: dragGhost.pageX, top: dragGhost.pageY, backgroundColor: theme.paper, borderColor: theme.ink }]}>
        <Text numberOfLines={1} style={[styles.dragGhostText, { color: theme.ink }]}>{eventById.get(dragGhost.eventId)?.title ?? ''}</Text>
      </View>
    </View> : null}
  </View>;
}

function makeStyles(theme: ThemeTokens) {
  return StyleSheet.create({
    scheduler: { flex: 1, minHeight: 0, position: 'relative', backgroundColor: theme.paper },
    timelinePane: { flex: 68, minHeight: 0, borderBottomWidth: 1, borderBottomColor: theme.borderOuter },
    trayPane: { flex: 32, minHeight: 0, backgroundColor: theme.panel, borderTopWidth: 2, borderTopColor: theme.ink },
    paneHeader: { minHeight: 42, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderBottomWidth: 1, borderBottomColor: theme.line, backgroundColor: theme.paper },
    paneTitle: { color: theme.ink, fontSize: 14, fontWeight: '800' },
    paneDetail: { color: theme.muted, fontSize: 10, fontWeight: '600' },
    timeline: { flex: 1, minHeight: 0 },
    timelineContent: { paddingHorizontal: 10, paddingVertical: 8, gap: 6 },
    courseCard: { minHeight: 54, flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 9, paddingVertical: 7, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.panel },
    courseRail: { width: 3, alignSelf: 'stretch' },
    cardTimes: { width: 46, alignSelf: 'stretch', justifyContent: 'center', gap: 1 },
    timeText: { color: theme.ink, fontFamily: 'Saira', fontSize: 12, fontWeight: '800', fontVariant: ['tabular-nums'] },
    endTimeText: { color: theme.muted, fontFamily: 'Saira', fontSize: 10, fontWeight: '600', fontVariant: ['tabular-nums'] },
    cardCopy: { flex: 1, minWidth: 0, gap: 3 },
    courseTitle: { color: theme.ink, fontSize: 13, fontWeight: '800' },
    cardSubtext: { color: theme.muted, fontSize: 10, fontWeight: '600' },
    chevron: { color: theme.muted, fontSize: 22 },
    pressed: { opacity: 0.72 },
    gapWrap: { minHeight: 62, borderWidth: 1, borderStyle: 'dashed', borderColor: theme.borderOuter, backgroundColor: theme.recess },
    gapHovered: { borderWidth: 2, borderColor: theme.ink, backgroundColor: theme.recess },
    gapButton: { flex: 1, paddingHorizontal: 9, paddingVertical: 6 },
    gapMeta: { minHeight: 42, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    gapDuration: { color: theme.ink, fontFamily: 'Saira', fontSize: 13, fontWeight: '800' },
    gapTime: { color: theme.muted, fontFamily: 'Saira', fontSize: 10, fontWeight: '700', fontVariant: ['tabular-nums'] },
    gapAction: { color: theme.ink, fontSize: 10, fontWeight: '800' },
    tickRail: { flex: 1, borderLeftWidth: 1, borderLeftColor: theme.line, marginLeft: 4 },
    tickRow: { height: 13, flexDirection: 'row', alignItems: 'center', gap: 5 },
    tickMark: { width: 7, height: 1, backgroundColor: theme.muted },
    tickLabel: { color: theme.muted, fontFamily: 'Saira', fontSize: 8, fontVariant: ['tabular-nums'] },
    placedCard: { minHeight: 54, flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 9, paddingVertical: 6, borderWidth: 1, borderColor: theme.line, borderLeftWidth: 4, position: 'relative' },
    placedTitle: { fontSize: 12, fontWeight: '800' },
    partMark: { fontSize: 10, fontWeight: '800' },
    removeButton: { width: 34, height: 38, alignItems: 'center', justifyContent: 'center', borderLeftWidth: 1, borderLeftColor: theme.line },
    removeMark: { fontSize: 24, lineHeight: 28, fontWeight: '400' },
    bumpedCard: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 10, borderWidth: 1, borderColor: theme.line, borderLeftWidth: 4, backgroundColor: theme.panel },
    bumpedTime: { width: 48, fontFamily: 'Saira', fontSize: 11, fontWeight: '800', fontVariant: ['tabular-nums'] },
    bumpedTitle: { fontSize: 12, fontWeight: '800' },
    emptyTimeline: { minHeight: 110, alignItems: 'center', justifyContent: 'center', gap: 5, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.panel },
    emptyTitle: { color: theme.ink, fontSize: 13, fontWeight: '800' },
    trayHeader: { minHeight: 55, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderBottomWidth: 1, borderBottomColor: theme.line },
    trayCount: { color: theme.ink, fontFamily: 'Saira', fontSize: 20, fontWeight: '800', fontVariant: ['tabular-nums'] },
    feedback: { height: 22, paddingHorizontal: 12, paddingTop: 3, fontSize: 10, fontWeight: '700' },
    trayScroll: { flex: 1, minHeight: 0 },
    trayContent: { alignItems: 'stretch', padding: 9, gap: 8 },
    blockCard: { width: 174, minHeight: 108, borderWidth: 1, borderColor: theme.line, borderLeftWidth: 4, position: 'relative', overflow: 'hidden' },
    blockPressable: { flex: 1, justifyContent: 'space-between', paddingHorizontal: 9, paddingVertical: 7, gap: 5 },
    blockMeta: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 5 },
    blockCategory: { flex: 1, fontFamily: 'Saira', fontSize: 9, fontWeight: '800' },
    durationText: { color: theme.ink, fontFamily: 'Saira', fontSize: 10, fontWeight: '800' },
    blockTitle: { flex: 1, fontSize: 12, lineHeight: 16, fontWeight: '800' },
    durationTrack: { width: '100%', height: 3 },
    durationFill: { height: 3 },
    blockFoot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    remainingText: { color: theme.muted, fontFamily: 'Saira', fontSize: 8, fontWeight: '700' },
    grip: { fontFamily: 'Saira', fontSize: 15, fontWeight: '800', letterSpacing: -3, transform: [{ rotate: '90deg' }] },
    chamfer: { position: 'absolute', right: 0, bottom: 0, width: 0, height: 0, borderTopWidth: 8, borderLeftWidth: 8, borderLeftColor: 'transparent' },
    emptyTray: { minWidth: 220, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center', gap: 5, borderWidth: 1, borderColor: theme.line },
    dragLayer: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 20 },
    dragGhost: { position: 'absolute', width: 172, minHeight: 38, justifyContent: 'center', paddingHorizontal: 10, borderWidth: 1, opacity: 0.72 },
    dragGhostText: { fontSize: 12, fontWeight: '800' },
  });
}
