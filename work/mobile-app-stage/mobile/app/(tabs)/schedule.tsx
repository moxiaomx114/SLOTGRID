import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { useAppState, useThemeTokens } from '@/src/state/app-state';
import type { DayOverride } from '@/src/domain/contracts';
import type { CampusCourse } from '@/src/domain/campus-presets';
import { applyDayOverridesToCourses, computeDayGapsV2, computeGapFreeSegments, courseKeyOf } from '@/src/domain/slots-v2';
import { detectRoomSwitchAlerts } from '@/src/domain/schedule-intelligence';
import { formatClock } from '@/src/domain/time';
import { AppCommandHeader, ChamferButton, SegmentBar } from '@/src/ui/endfield-primitives';
import { ScreenEntrance } from '@/src/ui/motion';
import { BlockScheduler } from '@/src/ui/block-scheduler';

type ScheduleView = 'today' | 'gaps' | 'week';

function localDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function dateAfter(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T12:00:00`);
  date.setDate(date.getDate() + days);
  return localDate(date);
}

function isoWeekday(isoDate: string): number {
  return (new Date(`${isoDate}T12:00:00`).getDay() + 6) % 7 + 1;
}

function courseOnDate(course: CampusCourse, date: string, weekday: number): boolean {
  return course.valid_from <= date && course.valid_to >= date && course.weekdays.includes(weekday);
}

function courseMinute(course: CampusCourse): number {
  return course.time;
}

export default function ScheduleScreen() {
  const state = useAppState();
  const theme = useThemeTokens();
  const [view, setView] = useState<ScheduleView>('today');
  const [buildingMode, setBuildingMode] = useState(false);
  const [weekDayOffset, setWeekDayOffset] = useState(0);
  const [alertsOpen, setAlertsOpen] = useState(true);
  const [courseEditor, setCourseEditor] = useState<CampusCourse | null>(null);
  const [selectedPlace, setSelectedPlace] = useState('');
  const [selectedRoom, setSelectedRoom] = useState('');
  const [message, setMessage] = useState('');
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const today = localDate(new Date());
  const weekStart = dateAfter(today, 1 - isoWeekday(today));
  const date = dateAfter(today, weekDayOffset);
  const weekday = isoWeekday(date);
  const alerts = useMemo(() => detectRoomSwitchAlerts(state.courseCatalog, today), [state.courseCatalog, today]);
  const dayCourses = useMemo(() => state.courseCatalog.filter((course) => courseOnDate(course, date, weekday))
    .sort((first, second) => courseMinute(first) - courseMinute(second) || (first.end_time ?? 0) - (second.end_time ?? 0)),
  [date, state.courseCatalog, weekday]);
  const effectiveCourses = useMemo(() => applyDayOverridesToCourses(state.courseCatalog, date, state.dayOverrides),
    [date, state.courseCatalog, state.dayOverrides]);
  const schedulerCourses = useMemo(() => dayCourses.map((course) => {
    const override = state.dayOverrides.filter((entry) => entry.date === date && entry.courseKey === courseKeyOf(course))
      .sort((first, second) => first.updatedAt.localeCompare(second.updatedAt)).at(-1);
    if (override?.kind === 'cancel') return { ...course, cancelled: true };
    return effectiveCourses.find((entry) => courseKeyOf(entry) === courseKeyOf(course)) ?? course;
  }), [date, dayCourses, effectiveCourses, state.dayOverrides]);
  const gaps = useMemo(() => state.courseCatalog.length ? computeDayGapsV2(state.courseCatalog, date, state.dayOverrides,
    state.activeCampusV2, state.activeMobilityProfile, {
      minGapThresholdMin: state.prefsV2.minGapThresholdMin,
      bufferMin: state.draft.buffer,
      restRules: state.restRules,
    }) : [], [date, state.activeCampusV2, state.activeMobilityProfile, state.courseCatalog, state.dayOverrides,
    state.draft.buffer, state.prefsV2.minGapThresholdMin, state.restRules]);

  const gapsWithFreeTime = useMemo(() => gaps.flatMap((gap) => {
    const segments = computeGapFreeSegments(gap, state.scheduledBlocks.filter((block) => block.date === date));
    const minuteNow = new Date().getHours() * 60 + new Date().getMinutes();
    return segments.map((segment) => ({
      gap,
      usableStartMin: Math.max(segment.startMin, date === today ? minuteNow : segment.startMin),
      usableEndMin: segment.endMin,
    })).filter(({ usableStartMin, usableEndMin }) => usableEndMin > usableStartMin);
  }), [date, gaps, state.scheduledBlocks, today]);

  const weeklyGaps = useMemo(() => Array.from({ length: 7 }, (_, index) => {
    const weekDate = dateAfter(weekStart, index);
    if (weekDate < today) return { date: weekDate, gaps: [] };
    const dateNow = new Date();
    const currentMinute = dateNow.getHours() * 60 + dateNow.getMinutes();
    return {
      date: weekDate,
      gaps: state.courseCatalog.length ? computeDayGapsV2(state.courseCatalog, weekDate, state.dayOverrides, state.activeCampusV2,
        state.activeMobilityProfile, {
          minGapThresholdMin: 1,
          bufferMin: state.draft.buffer,
          restRules: state.restRules,
        }).flatMap((gap) => computeGapFreeSegments(gap, state.scheduledBlocks.filter((block) => block.date === weekDate))
          .map((segment) => {
            const usableStartMin = Math.max(segment.startMin, weekDate === today ? currentMinute : segment.startMin);
            const usableMin = Math.max(0, segment.endMin - usableStartMin);
            return { ...gap, usableStartMin, usableEndMin: segment.endMin, usableMin };
          }).filter((gap) => gap.usableMin > 0)) : [],
    };
  }), [weekStart, today, state.courseCatalog, state.dayOverrides, state.activeCampusV2, state.activeMobilityProfile,
    state.scheduledBlocks, state.draft.buffer, state.restRules]);

  const overrideFor = (course: CampusCourse): DayOverride | undefined => state.dayOverrides
    .filter((override) => override.date === date && override.courseKey === courseKeyOf(course))
    .sort((first, second) => first.updatedAt.localeCompare(second.updatedAt)).at(-1);

  function openCourse(course: CampusCourse) {
    const override = state.dayOverrides.filter((entry) => entry.date === date && entry.courseKey === courseKeyOf(course))
      .sort((first, second) => first.updatedAt.localeCompare(second.updatedAt)).at(-1);
    setCourseEditor(course);
    setSelectedPlace(override?.kind === 'room_change' ? override.newPlace ?? course.place : course.place);
    setSelectedRoom(override?.kind === 'room_change' ? override.newRoom ?? course.room ?? '' : course.room ?? '');
    setMessage('');
  }

  async function saveOverride(kind: DayOverride['kind']) {
    if (!courseEditor) return;
    if (kind === 'room_change' && !selectedPlace.trim()) {
      setMessage('选择课程所在楼宇后再保存。');
      return;
    }
    const override: DayOverride = {
      id: `${date}|${courseKeyOf(courseEditor)}`,
      date,
      courseKey: courseKeyOf(courseEditor),
      kind,
      ...(kind === 'room_change' ? { newPlace: selectedPlace.trim(), newRoom: selectedRoom.trim() } : {}),
      updatedAt: new Date().toISOString(),
    };
    try {
      await state.setDayOverrideV2(override);
      setCourseEditor(null);
      setMessage('已更新 ' + date + ' 的课程与空窗。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '单日课程覆盖保存失败。');
    }
  }

  async function restoreCourse() {
    if (!courseEditor) return;
    try {
      await state.clearDayOverrideV2(date, courseKeyOf(courseEditor));
      setCourseEditor(null);
      setMessage('已恢复 ' + date + ' 的原课表。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '恢复课程失败。');
    }
  }

  function openRoute(gapDate: string, startMin: number, endMin: number, fromPlace: string, toPlace: string) {
    const safeEnd = Math.max(startMin + 1, endMin);
    const goal = toPlace || state.activeCampusV2.nodes.find((node) => node.id === state.activeCampusV2.defaultGoalNodeId)?.name || state.activeCampusV2.school;
    const start = fromPlace || state.activeCampusV2.nodes.find((node) => node.id === state.activeCampusV2.defaultStartNodeId)?.name || state.activeCampusV2.school;
    state.setPlanEntryMode('route');
    state.setPrefillDraft({
      date: gapDate,
      buffer: state.draft.buffer,
      start,
      goal,
      now: formatClock(startMin),
      classTime: formatClock(Math.min(1439, safeEnd + (toPlace ? state.activeMobilityProfile.overheadMin : 0))),
    });
    router.push('/(tabs)/arrange');
  }

  const weekChips = <View style={styles.dayChips}>
    {Array.from({ length: 7 }, (_, index) => {
      const chipDate = dateAfter(weekStart, index);
      const selected = weekDayOffset === chipDateDelta(today, chipDate);
      return <Pressable key={chipDate} accessibilityRole="button" accessibilityState={{ selected }}
        onPress={() => { setWeekDayOffset(chipDateDelta(today, chipDate)); setCourseEditor(null); }}
        style={[styles.dayChip, { borderColor: selected ? theme.ink : theme.line, backgroundColor: selected ? theme.ink : theme.panel }]}>
        <Text style={{ color: selected ? theme.panel : theme.muted, fontSize: 10, fontWeight: '800' }}>周{'一二三四五六日'[index]}</Text>
        <Text style={{ color: selected ? theme.panel : theme.ink, fontSize: 14, fontWeight: '900' }}>{chipDate.slice(8)}</Text>
      </Pressable>;
    })}
  </View>;

  const courseRow = (course: CampusCourse, index: number, showPeriod = false) => {
    const override = overrideFor(course);
    const cancelled = override?.kind === 'cancel';
    const current = effectiveCourses.find((candidate) => courseKeyOf(candidate) === courseKeyOf(course));
    return <Pressable key={course.id ?? courseKeyOf(course) + index} accessibilityRole="button"
      onPress={() => openCourse(course)}
      style={[styles.courseRow, { backgroundColor: theme.panel, borderColor: theme.line, opacity: cancelled ? 0.56 : 1 }]}>
      <View style={[styles.courseTimes, { borderColor: theme.line }]}>
        <Text style={[styles.time, { color: cancelled ? theme.muted : theme.ink, textDecorationLine: cancelled ? 'line-through' : 'none' }]}>{formatClock(course.time)}</Text>
        <Text style={[styles.smallText, { color: theme.muted, textDecorationLine: cancelled ? 'line-through' : 'none' }]}>{formatClock(course.end_time ?? course.time + 50)}</Text>
      </View>
      <View style={styles.courseCopy}>
        {showPeriod ? <Text style={[styles.tinyText, { color: theme.muted }]}>第 {index + 1} 节</Text> : null}
        <Text numberOfLines={1} style={[styles.courseName, { color: theme.ink, textDecorationLine: cancelled ? 'line-through' : 'none' }]}>{course.title}</Text>
        <Text numberOfLines={1} style={[styles.smallText, { color: theme.muted }]}>{cancelled ? '仅今日停课' : `${current?.delivery === 'online' ? '线上' : current?.place ?? course.place}${current?.room ? ' · ' + current.room : ''}`}</Text>
      </View>
      <Text style={[styles.overrideMark, { color: cancelled ? theme.amber : theme.muted }]}>{override ? '单日' : '›'}</Text>
    </Pressable>;
  };

  const todayRows = [...dayCourses.map((course, index) => ({
    kind: 'course' as const, start: course.time, course, index,
  })), ...gapsWithFreeTime.map((entry, index) => ({
    kind: 'gap' as const, start: entry.usableStartMin, entry, index,
  })), ...state.scheduledBlocks.filter((block) => block.date === date).map((block) => ({
    kind: 'block' as const, start: block.startMin, block, index: 0,
  }))].sort((first, second) => first.start - second.start);

  const scheduleBody = <ScrollView style={styles.bodyScroll} contentContainerStyle={styles.bodyContent} keyboardShouldPersistTaps="handled">
    {view === 'week' ? <View style={styles.dayPanel}>
      <Text style={[styles.sectionTitle, { color: theme.ink }]}>星期{'一二三四五六日'[weekday - 1]} · {date}</Text>
      {dayCourses.length ? dayCourses.map((course, index) => courseRow(course, index, true)) : <Text style={[styles.emptyLine, { color: theme.muted }]}>当日无有效课程</Text>}
      {gapsWithFreeTime.map(({ gap, usableStartMin, usableEndMin }, index) => <Pressable key={'period:' + gap.id + ':' + index} accessibilityRole="button"
        onPress={() => openRoute(date, usableStartMin, usableEndMin, gap.fromPlace, gap.toPlace)}
        style={[styles.weekGap, { borderColor: theme.line, backgroundColor: theme.recess }]}>
        <Text style={[styles.gapTitle, { color: theme.ink }]}>空窗 {Math.max(0, usableEndMin - usableStartMin)} 分</Text>
        <Text style={[styles.smallText, { color: theme.muted }]}>{formatClock(usableStartMin)}–{formatClock(usableEndMin)} · {gap.fromPlace || '自由时段'}{gap.toPlace ? ' → ' + gap.toPlace : ''}</Text>
      </Pressable>)}
    </View> : null}

    {view === 'today' ? <View style={styles.dayPanel}>
      <View style={styles.dateHeading}><View><Text style={[styles.tinyText, { color: theme.muted }]}>{weekdayLabel(weekday)} · {date}</Text><Text style={[styles.sectionTitle, { color: theme.ink }]}>今日时间轴</Text></View>
        <Text style={[styles.tinyText, { color: theme.muted }]}>{effectiveCourses.length} 门课 · {gapsWithFreeTime.length} 段空窗</Text></View>
      {todayRows.map((item) => {
        if (item.kind === 'course') return courseRow(item.course, item.index);
        if (item.kind === 'block') {
          const event = state.eventsV2.find((entry) => entry.id === item.block.eventId);
          if (!event) return null;
          const colorKey = event.category === 'cycle' ? 'catCycle' : event.category === 'ddl' ? 'catDdl'
            : event.category === 'fixed' ? 'catFixed' : event.category === 'habit' ? 'catHabit' : 'catErrand';
          const bumped = item.block.status === 'bumped';
          return <View key={'block:' + item.block.id} style={[styles.scheduledRow, {
            backgroundColor: theme.panel,
            borderColor: theme.line,
            borderLeftColor: bumped ? theme.amber : theme[colorKey],
          }]}>
            <Text style={[styles.tinyText, { color: bumped ? theme.amber : theme.muted }]}>
              {formatClock(item.block.startMin)}–{formatClock(item.block.endMin)}
            </Text>
            <Text numberOfLines={1} style={[styles.placedLabel, { flex: 1, color: theme.ink }]}>
              {bumped ? '突发挤出 · ' : '已排 · '}{event.title}{item.block.partTotal > 1 ? ` (${item.block.partIndex}/${item.block.partTotal})` : ''}
            </Text>
          </View>;
        }
        const { gap, usableStartMin, usableEndMin } = item.entry;
        const gapIndex = item.index;
        const grossFree = Math.max(0, usableEndMin - usableStartMin);
        if (!grossFree) return null;
        return <Pressable key={'gap:' + gap.id + ':' + gapIndex} accessibilityRole="button" onPress={() => openRoute(date, usableStartMin, usableEndMin, gap.fromPlace, gap.toPlace)}
          style={[styles.gapRow, { backgroundColor: theme.recess, borderColor: theme.line }]}>
          <View style={styles.gapHeader}><Text style={[styles.gapTitle, { color: theme.ink }]}>{grossFree ? `+${grossFree} 分` : '空窗已排满'}</Text>
            <Text style={[styles.tinyText, { color: theme.muted }]}>{formatClock(usableStartMin)}—{formatClock(usableEndMin)}</Text></View>
          {gap.travelMin > 0 ? <Text style={[styles.smallText, { color: theme.muted }]}>跨楼通勤 {gap.travelMin} 分 · {gap.fromPlace} → {gap.toPlace}</Text> : null}
          {grossFree ? <Text style={[styles.actionText, { color: theme.ink }]}>本段动线规划 ↗</Text> : null}
        </Pressable>;
      })}
      {!dayCourses.length && state.courseCatalog.length === 0 ? <View style={[styles.emptyState, { borderColor: theme.line, backgroundColor: theme.panel }]}>
        <Text style={[styles.sectionTitle, { color: theme.ink }]}>当天没有课程</Text>
        <Text style={[styles.smallText, { color: theme.muted }]}>在「04 我的」导入课表并设置作息节次。</Text>
        <ChamferButton title="前往 04 我的" variant="secondary" onPress={() => router.push('/(tabs)/profile')} />
      </View> : null}
      {!dayCourses.length && state.courseCatalog.length > 0 ? <Text style={[styles.emptyLine, { color: theme.muted }]}>当天没有课程 · 本周其他日期仍有安排</Text> : null}
    </View> : null}

    {view === 'gaps' ? <View style={styles.dayPanel}>
      <Text style={[styles.sectionTitle, { color: theme.ink }]}>本周净空窗</Text>
      {weeklyGaps.map(({ date: weekDate, gaps: dayGaps }) => <View key={weekDate} style={styles.weekDay}>
        <Text style={[styles.dayTitle, { color: theme.ink }]}>{weekdayLabel(isoWeekday(weekDate))} · {weekDate}</Text>
        {dayGaps.length ? dayGaps.map((gap) => {
          const minutes = gap.usableMin;
          const level = minutes < 8 ? 'red' : minutes < 25 ? 'yellow' : minutes < 91 ? 'green' : 'blue';
          const tint = level === 'red' ? theme.danger : level === 'yellow' ? theme.amber : level === 'green' ? theme.green : theme.blue;
          const canPlan = minutes >= Math.max(15, state.prefsV2.minGapThresholdMin);
          return <Pressable key={`${gap.id}:${gap.usableStartMin}`} accessibilityRole="button"
            accessibilityState={{ disabled: !canPlan }} disabled={!canPlan}
            onPress={() => openRoute(weekDate, gap.usableStartMin, gap.usableEndMin, gap.fromPlace, gap.toPlace)}
            style={[styles.weekGap, { borderColor: tint, backgroundColor: theme.panel, opacity: canPlan ? 1 : 0.68 }]}>
            <View style={[styles.levelRail, { backgroundColor: tint }]} />
            <View style={styles.flexOne}><Text style={[styles.gapTitle, { color: theme.ink }]}>+{minutes} 分 · 空窗</Text>
              <Text style={[styles.smallText, { color: theme.muted }]}>{formatClock(gap.usableStartMin)}—{formatClock(gap.usableEndMin)}{gap.travelMin ? ` · 通勤 ${gap.travelMin} 分` : ''}</Text>
              {gap.fromPlace || gap.toPlace ? <Text numberOfLines={1} style={[styles.tinyText, { color: theme.muted }]}>{gap.fromPlace || '自主安排'} → {gap.toPlace || '自主安排'}</Text> : null}</View>
            <Text style={[styles.tinyText, { color: tint }]}>{level.toUpperCase()}</Text>
          </Pressable>;
        }) : <Text style={[styles.emptyLine, { color: theme.muted }]}>没有剩余空窗</Text>}
      </View>)}
    </View> : null}
  </ScrollView>;

  const courseModal = <Modal visible={Boolean(courseEditor)} transparent animationType="slide" onRequestClose={() => setCourseEditor(null)}>
    <View style={styles.modalBackdrop}><View style={[styles.modalSheet, { backgroundColor: theme.paper, borderColor: theme.borderOuter }]}>
      <View style={styles.modalHeading}><View style={styles.flexOne}><Text style={[styles.sectionTitle, { color: theme.ink }]}>{courseEditor?.title ?? '课程'}</Text>
        <Text style={[styles.smallText, { color: theme.muted }]}>{date} · {formatClock(courseEditor?.time ?? 0)}–{formatClock(courseEditor?.end_time ?? 0)}</Text></View>
        <Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={() => setCourseEditor(null)} style={[styles.closeButton, { borderColor: theme.line }]}><Text style={[styles.sectionTitle, { color: theme.ink }]}>×</Text></Pressable>
      </View>
      <ScrollView contentContainerStyle={styles.modalContent} keyboardShouldPersistTaps="handled">
        <Text style={[styles.smallText, { color: theme.muted }]}>单日覆盖 · 仅写入本机课表</Text>
        <ChamferButton title="仅今日停课" variant="secondary" onPress={() => void saveOverride('cancel')} />
        <Text style={[styles.label, { color: theme.ink }]}>临时教室 · 本校建筑</Text>
        <View style={styles.placeChoices}>{state.activeCampusV2.nodes.map((node) =>
          <Pressable key={node.id} accessibilityRole="button" accessibilityState={{ selected: selectedPlace === node.name }}
            onPress={() => setSelectedPlace(node.name)} style={[styles.placeChip, { borderColor: selectedPlace === node.name ? theme.ink : theme.line, backgroundColor: selectedPlace === node.name ? theme.surfaceAlt : theme.panel }]}>
            <Text numberOfLines={1} style={[styles.smallText, { color: theme.ink }]}>{node.name}</Text>
          </Pressable>)}</View>
        <TextInput accessibilityLabel="门牌" value={selectedRoom} onChangeText={setSelectedRoom} placeholder="门牌，例如 203" placeholderTextColor={theme.muted}
          style={[styles.roomField, { color: theme.ink, backgroundColor: theme.panel, borderColor: theme.line }]} />
        <ChamferButton title="保存临时教室" variant="secondary" onPress={() => void saveOverride('room_change')} />
        <ChamferButton title="转线上课程" variant="secondary" onPress={() => void saveOverride('online')} />
        <ChamferButton title="恢复原课表" variant="secondary" onPress={() => void restoreCourse()} />
        {message ? <Text style={[styles.smallText, { color: theme.amber }]}>{message}</Text> : null}
      </ScrollView>
    </View></View>
  </Modal>;

  return <ScreenEntrance variant="slots" motion={state.prefsV2.motion} style={styles.screen}>
    <AppCommandHeader index="02" module="SLOTS" title="课表空窗" />
    <View style={styles.toolbar}>
      <View style={styles.segmentWrap}><SegmentBar options={[
        { value: 'today', label: '今日安排' }, { value: 'gaps', label: '本周空窗' }, { value: 'week', label: '整周课表' },
      ]} value={view} onChange={(value) => { setView(value as ScheduleView); if (value !== 'today') setBuildingMode(false); }} /></View>
      <Pressable accessibilityRole="switch" accessibilityState={{ checked: buildingMode }} onPress={() => { setView('today'); setBuildingMode((enabled) => !enabled); }}
        style={[styles.buildToggle, { borderColor: buildingMode ? theme.ink : theme.borderOuter, backgroundColor: buildingMode ? theme.ink : theme.panel }]}>
        <Text style={[styles.toggleMark, { color: buildingMode ? theme.signal : theme.muted }]}>{buildingMode ? '■' : '□'}</Text>
        <Text numberOfLines={2} style={[styles.toggleText, { color: buildingMode ? theme.panel : theme.ink }]}>积木排程</Text>
      </Pressable>
    </View>

    {alerts.length > 0 ? <View style={[styles.alertPanel, { backgroundColor: theme.surfaceAlt, borderColor: theme.line, borderLeftColor: theme.signal }]}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: alertsOpen }} onPress={() => setAlertsOpen((expanded) => !expanded)} style={styles.alertHeading}>
        <Text style={[styles.alertTitle, { color: theme.ink }]}>课表变更提示 · {alerts.length}</Text>
        <Text style={[styles.alertTitle, { color: theme.ink }]}>{alertsOpen ? '−' : '+'}</Text>
      </Pressable>
      {alertsOpen ? alerts.map((alert, index) => <Text key={`${alert.title}-${alert.date}-${index}`} numberOfLines={2} style={[styles.alertLine, { color: theme.ink }]}>
        {alert.date} · {alert.title} · {alert.online ? '转线上' : `${alert.from} → ${alert.to}`}
      </Text>) : null}
    </View> : null}

    {view !== 'today' ? <View style={[styles.toolbarDate, { borderColor: theme.line }]}>{weekChips}</View> : null}
    {message && !courseEditor ? <Text style={[styles.statusLine, { color: theme.amber }]}>{message}</Text> : null}
    {buildingMode ? <BlockScheduler date={date} courses={schedulerCourses} gaps={gaps} events={state.eventsV2}
      blocks={state.scheduledBlocks} onCoursePress={openCourse} /> : scheduleBody}
    {courseModal}
  </ScreenEntrance>;
}

function chipDateDelta(today: string, selectedDate: string): number {
  return Math.round((new Date(`${selectedDate}T12:00:00`).getTime() - new Date(`${today}T12:00:00`).getTime()) / 86400000);
}

function weekdayLabel(weekday: number): string {
  return '星期' + '一二三四五六日'[weekday - 1];
}

function makeStyles(theme: ReturnType<typeof useThemeTokens>) {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: theme.paper },
    toolbar: { flexDirection: 'row', alignItems: 'stretch', gap: 6, paddingHorizontal: 10, paddingVertical: 8, backgroundColor: theme.paper },
    segmentWrap: { flex: 1 },
    buildToggle: { width: 78, minHeight: 48, borderWidth: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, paddingHorizontal: 4 },
    toggleMark: { fontSize: 11, fontWeight: '900' },
    toggleText: { flexShrink: 1, textAlign: 'center', fontSize: 11, fontWeight: '800' },
    toolbarDate: { borderTopWidth: 1, borderBottomWidth: 1 },
    bodyScroll: { flex: 1 },
    bodyContent: { gap: 10, padding: 10, paddingBottom: 22 },
    dayPanel: { gap: 8 },
    dateHeading: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    dayChips: { flexDirection: 'row', gap: 4, paddingHorizontal: 8, paddingVertical: 8 },
    dayChip: { flex: 1, minHeight: 43, borderWidth: 1, alignItems: 'center', justifyContent: 'center', gap: 2, paddingVertical: 3 },
    sectionTitle: { fontSize: 16, fontWeight: '900' },
    dayTitle: { fontSize: 14, fontWeight: '800', paddingTop: 8, paddingBottom: 3 },
    courseRow: { minHeight: 70, flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderLeftWidth: 3, gap: 10, padding: 9 },
    courseTimes: { width: 59, alignSelf: 'stretch', justifyContent: 'center', borderRightWidth: 1, gap: 2 },
    courseCopy: { flex: 1, gap: 3 },
    time: { fontSize: 15, fontWeight: '900' },
    courseName: { fontSize: 14, fontWeight: '800' },
    smallText: { fontSize: 11, lineHeight: 15 },
    tinyText: { fontSize: 9, fontWeight: '800', letterSpacing: 0.2 },
    overrideMark: { fontSize: 12, fontWeight: '800' },
    gapRow: { minHeight: 60, borderWidth: 1, borderLeftWidth: 3, gap: 4, padding: 9 },
    gapHeader: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 6 },
    gapTitle: { fontSize: 14, fontWeight: '900' },
    placedLabel: { fontSize: 11, fontWeight: '700', paddingTop: 3 },
    scheduledRow: { minHeight: 35, flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderLeftWidth: 4, paddingHorizontal: 9, paddingVertical: 5 },
    actionText: { fontSize: 10, fontWeight: '800', alignSelf: 'flex-end' },
    emptyLine: { fontSize: 12, lineHeight: 18, paddingVertical: 8 },
    emptyState: { alignItems: 'flex-start', borderWidth: 1, gap: 9, padding: 12 },
    weekDay: { gap: 6, borderTopWidth: 1, borderTopColor: theme.line, paddingTop: 4 },
    weekGap: { minHeight: 56, borderWidth: 1, flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 9, paddingVertical: 7 },
    levelRail: { width: 4, alignSelf: 'stretch' },
    flexOne: { flex: 1, gap: 4 },
    alertPanel: { borderLeftWidth: 3, borderTopWidth: 1, borderBottomWidth: 1, paddingHorizontal: 10, paddingVertical: 6 },
    alertHeading: { minHeight: 22, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    alertTitle: { fontSize: 11, fontWeight: '900' },
    alertLine: { fontSize: 10, fontWeight: '700', lineHeight: 15 },
    statusLine: { paddingHorizontal: 12, fontSize: 11 },
    modalBackdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: '#00000099' },
    modalSheet: { maxHeight: '84%', borderWidth: 1, borderBottomWidth: 0, paddingHorizontal: 14, paddingTop: 13, paddingBottom: 22, gap: 10 },
    modalHeading: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    modalContent: { gap: 9, paddingBottom: 10 },
    closeButton: { width: 39, height: 39, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
    label: { fontSize: 12, fontWeight: '800' },
    placeChoices: { flexDirection: 'row', flexWrap: 'wrap', gap: 5 },
    placeChip: { maxWidth: '48%', borderWidth: 1, paddingHorizontal: 8, paddingVertical: 8 },
    roomField: { minHeight: 46, borderWidth: 1, paddingHorizontal: 10 },
  });
}
