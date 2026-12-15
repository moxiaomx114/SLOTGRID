import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';

import { completeInboxNotice, listInboxNotices, type InboxNoticeRecord } from '@/src/data/repository';
import { computeShortestPathV2, setEdgeAttr } from '@/src/domain/campus-v2';
import { audit, plan as planRoute } from '@/src/domain/planner';
import {
  deriveStandbyBrief, buildQuickDemoTripExecution, formatCredentialCard,
  computeMarginGauge, getTripTelemetry,
} from '@/src/domain/trip-v2';
import type { StandbyBrief } from '@/src/domain/trip-v2';
import type {
  ActiveTripExecution, CampusEdgeV2, CampusNodeV2, EventCredential, IncidentRecoveryOption, MapViewMode,
} from '@/src/domain/contracts';
import type { ScheduleCourse } from '@/src/domain/schedule-intelligence';
import { suggestFastestMobilityRecovery } from '@/src/domain/mobility-v2';
import type { CampusSnapshot, RoutePlan } from '@/src/domain/types';
import { useAppState, useThemeTokens } from '@/src/state/app-state';
import {
  AppCommandHeader, ChamferButton, CollapsibleDrawer, EndfieldPlate, RecordBadge,
} from '@/src/ui/endfield-primitives';
import { CampusTopologyCanvas } from '@/src/ui/campus-topology';
import { Code39Barcode, SlotgridIcon } from '@/src/ui/icons';
import { ScreenEntrance, triggerHaptic } from '@/src/ui/motion';

const INCIDENT_EXAMPLES = ['驿站开始排长队', '导师临时叫去办公室', '突发小雨', '要回宿舍取资料'];
const CREDENTIAL_KINDS: { kind: EventCredential['kind']; label: string }[] = [
  { kind: 'pickup', label: '取件码' },
  { kind: 'food', label: '取餐码' },
  { kind: 'booking', label: '预约号' },
  { kind: 'plain', label: '普通任务' },
];

export default function ItineraryScreen() {
  const state = useAppState();
  const theme = useThemeTokens();
  const [now, setNow] = useState(() => new Date());
  const [notices, setNotices] = useState<InboxNoticeRecord[]>([]);
  const [originPickerOpen, setOriginPickerOpen] = useState(false);
  const [credentialStopId, setCredentialStopId] = useState<string | null>(null);
  const [credentialKind, setCredentialKind] = useState<EventCredential['kind']>('plain');
  const [credentialCode, setCredentialCode] = useState('');
  const [credentialNote, setCredentialNote] = useState('');
  const [phraseDraft, setPhraseDraft] = useState('');
  const [incidentText, setIncidentText] = useState('');
  const [incidentMinutes, setIncidentMinutes] = useState('20');
  const [incidentOpen, setIncidentOpen] = useState(false);
  const [recoveryOptions, setRecoveryOptions] = useState<IncidentRecoveryOption[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [noticeText, setNoticeText] = useState('');
  const [quietEnded, setQuietEnded] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(timer);
  }, []);

  useFocusEffect(useCallback(() => {
    let alive = true;
    void listInboxNotices().then((rows) => { if (alive) setNotices(rows); }).catch(() => undefined);
    return () => { alive = false; };
  }, []));

  const campus = useMemo(() => state.activeTripExec
    ? state.campusesV2.find((item) => item.id === state.activeTripExec!.campusId) ?? state.activeCampusV2
    : state.activeCampusV2, [state.activeCampusV2, state.activeTripExec, state.campusesV2]);
  const mobility = state.mobilityProfiles.find((item) => item.id === state.activeTripExec?.mobilityId)
    ?? state.activeMobilityProfile;
  const brief = useMemo(() => deriveStandbyBrief(
    state.activeCampusV2, state.courseCatalog, state.activeMobilityProfile, now, state.standbyOriginNodeId,
  ), [now, state.activeCampusV2, state.activeMobilityProfile, state.courseCatalog, state.standbyOriginNodeId]);
  const execution = state.activeTripExec;
  const currentNode = campus.nodes.find((node) => node.id === state.standbyOriginNodeId)
    ?? campus.nodes.find((node) => node.id === campus.defaultStartNodeId);
  const nextCourse = brief.nextCourse;
  const goalNode = findCourseNode(state.activeCampusV2, nextCourse?.place)
    ?? state.activeCampusV2.nodes.find((node) => node.id === campus.defaultGoalNodeId);
  const tripMode = execution?.phase === 'class' ? 'class' : execution?.phase
    ?? (brief.mode === 'class' && !quietEnded ? 'class' : 'idle');
  useEffect(() => {
    if (brief.mode === 'idle') setQuietEnded(false);
  }, [brief.mode]);
  const telemetry = useMemo(() => execution
    ? getTripTelemetry(campus, mobility, execution, now)
    : null, [campus, execution, mobility, now]);
  const currentStop = execution?.stops[execution.currentStopIndex];
  const editorStop = execution?.stops.find((stop) => stop.stopId === credentialStopId);
  const incidentPhrases = state.customPhrases.filter((phrase) => phrase.kind === 'incident');
  const toast = useCallback((value: string) => {
    setMessage(value);
    const timer = setTimeout(() => setMessage((current) => current === value ? '' : current), 2600);
    return () => clearTimeout(timer);
  }, []);

  const createQuickExecution = useCallback(async (originId = brief.originNodeId, destinationId = goalNode?.id) => {
    if (!destinationId) throw new Error('请先选择一栋可达的教学楼。');
    const route = computeShortestPathV2(state.activeCampusV2, originId, destinationId, state.activeMobilityProfile);
    const budget = Math.max(15, brief.netFreeMin, (route?.minutes ?? 0) + 20);
    const quick = buildQuickDemoTripExecution(state.activeCampusV2, state.activeMobilityProfile, originId, destinationId, budget);
    const nowMinute = now.getHours() * 60 + now.getMinutes();
    if (nowMinute + budget <= 1440) {
      const snapshot = { ...quick.snapshot, now: nowMinute, deadline: nowMinute + budget };
      const routePlan = planRoute(snapshot);
      if (routePlan.status === 'ok' && audit(snapshot, routePlan).length === 0) {
        quick.snapshot = snapshot;
        quick.plan = routePlan;
      }
    }
    await state.startTripExecution(quick);
    return quick;
  }, [brief.netFreeMin, brief.originNodeId, goalNode?.id, now, state]);

  const goArrange = () => {
    const destination = goalNode;
    const origin = campus.nodes.find((node) => node.id === brief.originNodeId) ?? currentNode;
    if (!origin || !destination || !nextCourse) {
      toast('今日没有待赶课程，请先在课表中查看安排。');
      return;
    }
    state.setPrefillDraft({
      start: origin.name,
      goal: destination.name,
      now: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
      classTime: clockFromMinute(nextCourse.time),
    });
    router.push('/(tabs)/arrange');
  };

  const startDemo = async () => {
    try {
      setBusy(true);
      await createQuickExecution();
      toast('两拍行程已就绪。');
    } catch (error) {
      toast(error instanceof Error ? error.message : '行程暂时无法启动。');
    } finally {
      setBusy(false);
    }
  };

  const updateMapEdge = async (edge: CampusEdgeV2) => {
    const currentEdge = campus.edges.find((item) => item.id === edge.id);
    if (!currentEdge) return;
    try {
      const next = setEdgeAttr(campus, edge.id, currentEdge.attr === 'blocked' ? 'normal' : 'blocked');
      await state.saveCampusV2(next);
      toast(currentEdge.attr === 'blocked' ? '路段已恢复，路线已重算。' : '路段已封闭，路线已重算。');
    } catch {
      toast('路段状态未保存。');
    }
  };

  const routePress = async (event: 'arrive' | 'complete_stop' | 'skip_stop' | 'finish_trip' | 'undo_stop', stopId?: string) => {
    if (!execution) return;
    const before = execution.stops[execution.currentStopIndex];
    try {
      const result = await state.advanceTripExecution(event, stopId);
      if (!result) return;
      if (event === 'arrive') {
        triggerHaptic('confirm', state.prefsV2.haptic);
        if (result.driftExceeded) toast(`实测偏差 ${Math.round(result.execution.stops[result.execution.currentStopIndex]?.driftMin ?? 0)} 分，已重新复核。`);
      }
      if (event === 'complete_stop' && before?.credential.kind === 'pickup') {
        const match = notices.filter((notice) => !notice.completed
          && (notice.place === before.placeName || notice.place === before.nodeId)
          && (!before.credential.code || notice.code === before.credential.code));
        await Promise.all(match.map((notice) => completeInboxNotice(notice.notice_id)));
        if (match.length) setNotices((items) => items.map((notice) => match.some((item) => item.notice_id === notice.notice_id)
          ? { ...notice, completed: true } : notice));
      }
      if (event === 'complete_stop') {
        triggerHaptic('confirm', state.prefsV2.haptic);
        toast('本站已核销。');
      } else if (event === 'skip_stop') toast('已跳过本站。');
      else if (event === 'finish_trip') toast('已切入上课安静态。');
    } catch (error) {
      toast(error instanceof Error ? error.message : '行程状态暂时无法保存。');
    }
  };

  const chooseOrigin = async (node: CampusNodeV2) => {
    try {
      await state.setStandbyOriginNodeId(node.id);
      setOriginPickerOpen(false);
      triggerHaptic('tap', state.prefsV2.haptic);
      toast(`起点已切换到 ${node.name}。`);
    } catch {
      toast('起点未保存。');
    }
  };

  const openCredentialEditor = (stopId: string) => {
    const stop = execution?.stops.find((item) => item.stopId === stopId);
    if (!stop) return;
    setCredentialStopId(stopId);
    setCredentialKind(stop.credential.kind);
    setCredentialCode(stop.credential.code ?? '');
    setCredentialNote(stop.credential.note);
  };

  const saveCredential = async () => {
    if (!credentialStopId) return;
    const code = credentialKind === 'plain' ? null : credentialCode.trim().toUpperCase();
    if (code && !/^[0-9A-Z. $/+%-]+$/.test(code)) {
      setNoticeText('Code 39 支持英文、数字、空格及 - . $ / + %。');
      return;
    }
    try {
      await state.updateStopCredential(credentialStopId, {
        kind: credentialKind, code, note: credentialNote.trim(),
      });
      setCredentialStopId(null);
      setNoticeText('凭据已保存。');
    } catch (error) {
      setNoticeText(error instanceof Error ? error.message : '凭据未保存。');
    }
  };

  const submitIncident = async () => {
    const description = incidentText.trim();
    const minutes = Number(incidentMinutes);
    if (!description) {
      setNoticeText('请选择一条短语或写下突发情况。');
      return;
    }
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 180) {
      setNoticeText('额外耗时需为 0–180 分钟。');
      return;
    }
    try {
      setBusy(true);
      if (!execution) await createQuickExecution();
      await state.markTripIncidentActive();
      const options = state.getIncidentRecoveryOptions(minutes);
      setRecoveryOptions(options);
      setIncidentOpen(false);
      setNoticeText('已按本机路网复核三种方案，请选择一种。');
    } catch (error) {
      setNoticeText(error instanceof Error ? error.message : '突发事项复核失败。');
    } finally {
      setBusy(false);
    }
  };

  const applyRecovery = async (option: IncidentRecoveryOption) => {
    const minutes = Number(incidentMinutes);
    if (option.projectedMarginMin === null || !execution) return;
    try {
      setBusy(true);
      await state.applyIncidentRecovery(option, minutes);
      setRecoveryOptions(null);
      toast('恢复方案已执行，突发样本已隔离标记。');
    } catch (error) {
      setNoticeText(error instanceof Error ? error.message : '恢复方案暂时无法执行。');
    } finally {
      setBusy(false);
    }
  };

  const setMapView = (view: MapViewMode) => { void state.updatePrefsV2({ mapView: view }).catch(() => undefined); };

  const renderMap = (nodeIds: string[], routeMinutes: number | null, focusNodeId?: string | null) => (
    <View style={styles.mapWrap}>
      <CampusTopologyCanvas
        campus={campus}
        mobility={mobility}
        mapView={state.prefsV2.mapView}
        onMapViewChange={setMapView}
        activeNodeIds={nodeIds}
        activeEdgeIds={edgesForRoute(campus, nodeIds)}
        currentNodeId={tripMode === 'idle' ? brief.originNodeId : telemetry?.currentNodeId}
        alertNodeId={focusNodeId}
        onNodePress={tripMode === 'idle' ? (node) => { void chooseOrigin(node); } : undefined}
        onEdgePress={(edge) => { void updateMapEdge(edge); }}
        routeMinutes={routeMinutes}
        compact
      />
    </View>
  );

  const renderMobilityBar = () => (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.mobilityScroll} contentContainerStyle={styles.mobilityRow}>
      {state.mobilityProfiles.map((profile) => {
        const selected = profile.id === state.activeMobilityProfile.id;
        return <Pressable key={profile.id} accessibilityRole="button" accessibilityState={{ selected }}
          onPress={() => { void state.selectMobilityProfile(profile.id).catch(() => toast('通行方式未切换。')); }}
          style={[styles.mobilityChip, { borderColor: selected ? theme.ink : theme.line, backgroundColor: selected ? theme.ink : theme.panel }]}>
          <Text numberOfLines={1} style={[styles.mobilityText, { color: selected ? theme.cmdFg : theme.ink }]}>{profile.short} / {profile.name}</Text>
        </Pressable>;
      })}
    </ScrollView>
  );

  const renderGuide = () => !state.prefsV2.guideDismissed ? <View style={[styles.guide, { borderColor: theme.line, backgroundColor: theme.panel }]}>
    <View style={styles.guideTop}><Text style={[styles.eyebrow, { color: theme.muted }]}>// 新手指引</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="关闭引导" hitSlop={8} onPress={() => { void state.updatePrefsV2({ guideDismissed: true }); }}><Text style={[styles.closeMark, { color: theme.ink }]}>×</Text></Pressable></View>
    <View style={styles.guideSteps}>{['查看净空窗', '选择顺路站点', '到站后办理核销'].map((step, index) => <View key={step} style={styles.guideStep}>
      <RecordBadge label={String(index + 1).padStart(2, '0')} state={index === 0 ? 'current' : 'upcoming'} />
      <Text style={[styles.guideText, { color: theme.ink }]}>{step}</Text>
    </View>)}</View>
  </View> : null;

  const renderIdle = () => {
    const origin = campus.nodes.find((node) => node.id === brief.originNodeId) ?? currentNode;
    const destination = goalNode;
    const path = origin && destination
      ? computeShortestPathV2(state.activeCampusV2, origin.id, destination.id, state.activeMobilityProfile)
      : null;
    const freeMin = brief.netFreeMin;
    const gauge = computeMarginGauge(freeMin, Math.max(freeMin, brief.countdownMin ?? freeMin, 1));
    const pickupNotices = notices.filter((notice) => !notice.completed && notice.code);
    const marginColor = gauge.level === 'critical' ? theme.terracotta : gauge.level === 'warn' ? theme.amber : theme.muted;
    return <>
      {renderGuide()}
      {pendingReview(state.pendingTripReview) ? <ReviewCard
        review={state.pendingTripReview!}
        theme={theme}
        onConfirm={() => { void state.confirmTripRouteReview().catch((error: unknown) => toast(error instanceof Error ? error.message : '路线更新未确认。')); }}
      /> : null}
      <EndfieldPlate kicker={`${state.activeCampusV2.short} / 待机简报`} status="STANDBY" style={styles.heroPlate}>
        <Text style={[styles.eyebrow, { color: theme.muted }]}>// 下一节课</Text>
        <Text adjustsFontSizeToFit numberOfLines={2} minimumFontScale={0.86} style={[styles.nextCourseName, { color: theme.ink }]}>{nextCourse?.title ?? '今日课程已结束'}</Text>
        <Text style={[styles.bodyCopy, { color: theme.muted }]}>{nextCourse ? `${nextCourse.room ?? nextCourse.place} / ${clockFromMinute(nextCourse.time)} 开始` : '今天没有后续课程。'}</Text>
        <View style={[styles.divider, { backgroundColor: theme.line }]} />
        <View style={styles.freeRow}><View style={styles.freeNumberBox}>
          <Text style={[styles.eyebrow, { color: theme.muted }]}>当前净空窗</Text>
          <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75} style={[styles.freeNumber, { color: theme.ink }]}>{String(freeMin).padStart(2, '0')}<Text style={styles.minuteUnit}> 分</Text></Text>
        </View><View style={styles.classCount}><Text style={[styles.eyebrow, { color: theme.muted }]}>距开课</Text>
          <Text style={[styles.countNumber, { color: theme.ink }]}>{brief.countdownMin === null ? '—' : `${brief.countdownMin} 分钟`}</Text>
        </View></View>
        <MarginSegments filled={gauge.filled} color={marginColor} muted={theme.line} />
        <View style={styles.originRow}><Text style={[styles.eyebrow, { color: theme.muted }]}>起点</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="选择当前位置建筑" onPress={() => setOriginPickerOpen(true)} style={[styles.originButton, { borderColor: theme.borderOuter, backgroundColor: theme.surfaceAlt }]}>
            <SlotgridIcon name="pin" size={16} color={theme.ink} />
            <Text numberOfLines={1} style={[styles.originLabel, { color: theme.ink }]}>{origin?.code ?? 'ND-01'} 推算位置 / {origin?.name ?? '选择建筑'}</Text>
            <Text style={{ color: theme.ink }}>⌄</Text>
          </Pressable>
        </View>
        {destination ? <View style={[styles.goalLine, { borderColor: theme.line }]}><Text style={[styles.eyebrow, { color: theme.muted }]}>下一教室</Text>
          <Text numberOfLines={1} style={[styles.goalName, { color: theme.ink }]}>{destination.code} / {destination.name}{nextCourse?.room ? ` · ${nextCourse.room}` : ''}</Text>
          <Text style={[styles.bodyCopy, { color: path ? theme.muted : theme.terracotta }]}>{path ? `本机最短路 ${path.minutes} 分钟` : '当前校区没有可达路段'}</Text>
        </View> : null}
        {pickupNotices.length ? <View style={[styles.noticeBar, { backgroundColor: theme.surfaceAlt, borderLeftColor: theme.amber }]}>
          <SlotgridIcon name="route" size={15} color={theme.ink} /><Text numberOfLines={2} style={[styles.bodyCopy, styles.noticeText, { color: theme.ink }]}>未取凭据 {pickupNotices.length} 份 / {pickupNotices[0].place ?? '待选站点'} · {pickupNotices[0].code}</Text>
        </View> : null}
        <View style={styles.ctaGroup}>
          <ChamferButton title="规划本段顺路行程 →" onPress={goArrange} disabled={!nextCourse || !destination || !path} />
          <ChamferButton title={busy ? '正在准备行程…' : '快速两拍出发'} variant="secondary" onPress={() => { void startDemo(); }} disabled={busy || !destination} />
        </View>
      </EndfieldPlate>
      <CollapsibleDrawer title="校园地图与当前路线" count={state.prefsV2.mapView === '2d' ? '2D' : '2.5D'}>
        {renderMap(path?.nodeIds ?? [], path?.minutes ?? null, path ? null : brief.originNodeId)}
        {renderMobilityBar()}
      </CollapsibleDrawer>
    </>;
  };

  const renderExecution = () => {
    if (!execution || !telemetry) return null;
    const margin = telemetry.marginMin;
    const gauge = computeMarginGauge(margin, Math.max(1, execution.snapshot.deadline - execution.snapshot.now));
    const gaugeColor = gauge.level === 'critical' ? '#D9381E' : gauge.level === 'warn' ? theme.amber : theme.muted;
    const isHandle = execution.phase === 'handle';
    const activeStop = execution.stops[execution.currentStopIndex];
    const nextNode = activeStop ? campus.nodes.find((node) => node.id === activeStop.nodeId) : null;
    const mapFocus = gauge.level === 'critical' ? nextNode?.id ?? telemetry.goalNodeId : null;
    const credential = activeStop ? formatCredentialCard(activeStop.credential) : null;
    const task = activeStop ? execution.snapshot.tasks.find((item) => item.id === activeStop.stopId) : null;
    const recovery = isHandle && telemetry
      ? suggestFastestMobilityRecovery(campus, telemetry.remainingSnapshot, telemetry.remainingPlan, mobility.id, state.mobilityProfiles)
      : null;
    const handlingElapsed = activeStop?.actualArriveIso
      ? Math.max(0, Math.floor((now.getTime() - Date.parse(activeStop.actualArriveIso)) / 60_000)) : 0;
    const remainingRoute = telemetry.routeNodeIds;
    return <>
      <EndfieldPlate kicker="// 行程余量" status={execution.isIncidentActive ? '突发复核' : execution.phase.toUpperCase()} style={styles.telemetryPlate}>
        <View style={styles.telemetryHeading}><Text style={[styles.eyebrow, { color: theme.muted }]}>时间余量 / 24 格</Text><Text style={[styles.eyebrow, { color: gaugeColor }]}>{gauge.level === 'critical' ? '高危' : gauge.level === 'warn' ? '警示' : '正常'}</Text></View>
        <MarginSegments filled={gauge.filled} color={gaugeColor} muted={theme.line} />
        <View style={[styles.metricsRow, { borderColor: theme.line }]}>
          <Metric label="预计到达" value={telemetry.arrivalMin === null ? '—' : clockFromMinute(telemetry.arrivalMin)} color={theme.ink} />
          <Metric label="最晚到课" value={clockFromMinute(execution.snapshot.deadline)} color={theme.ink} />
          <Metric label="截止余量" value={margin === null ? '—' : `${margin} 分`} color={gauge.level === 'nominal' ? theme.ink : gaugeColor} />
        </View>
      </EndfieldPlate>

      {execution.phase === 'travel' ? <EndfieldPlate kicker={`// 赶路 / ${execution.currentStopIndex + 1} OF ${execution.stops.length}`} status="TRAVEL" style={styles.phasePlate}>
        <Text style={[styles.eyebrow, { color: theme.muted }]}>目标站点</Text>
        <Text adjustsFontSizeToFit numberOfLines={2} minimumFontScale={0.84} style={[styles.stationTitle, { color: theme.ink }]}>{activeStop?.placeName ?? campus.nodes.find((node) => node.id === telemetry.goalNodeId)?.name ?? '直达教学楼'}</Text>
        {activeStop && credential ? <CredentialCard
          title={credential.title}
          code={credential.code}
          note={credential.note || activeStop.label}
          showBarcode={credential.showBarcode}
          theme={theme}
          onEdit={() => openCredentialEditor(activeStop.stopId)}
        /> : <Text style={[styles.bodyCopy, { color: theme.muted }]}>本段没有顺路事务，直接前往教学楼。</Text>}
        <ChamferButton title="我已到达 · 开始办理 →" onPress={() => { void routePress('arrive'); }} />
        {activeStop ? <ChamferButton title="跳过此站" variant="secondary" onPress={() => { void routePress('skip_stop'); }} /> : null}
      </EndfieldPlate> : null}

      {execution.phase === 'handle' ? <EndfieldPlate kicker="// 办理 / 核销" status="HANDLE" style={styles.phasePlate}>
        <Text style={[styles.eyebrow, { color: theme.muted }]}>正在办理</Text>
        <Text adjustsFontSizeToFit numberOfLines={2} minimumFontScale={0.86} style={[styles.stationTitle, { color: theme.ink }]}>{activeStop?.label ?? '当前事务'}</Text>
        {activeStop && credential ? <CredentialCard
          title={credential.title}
          code={credential.code}
          note={credential.note || activeStop.placeName}
          showBarcode={credential.showBarcode}
          theme={theme}
          onEdit={() => openCredentialEditor(activeStop.stopId)}
        /> : null}
        {activeStop && Math.abs(activeStop.driftMin) > 2 ? <View style={[styles.driftAlert, { backgroundColor: theme.amberSoft, borderLeftColor: theme.amber }]}>
          <Text style={[styles.driftTitle, { color: theme.ink }]}>实测偏慢 +{Math.max(0, Math.round(activeStop.driftMin))} 分 · 已触发 &gt;2m 漂移复审</Text>
          {recovery?.suggested && recovery.result ? <Text style={[styles.bodyCopy, { color: theme.ink }]}>{recovery.message}</Text> : null}
        </View> : null}
        {recovery?.suggested ? <View style={[styles.recoveryCard, { borderColor: theme.line }]}>
          <Text style={[styles.eyebrow, { color: theme.muted }]}>提速救场</Text>
          <Text style={[styles.bodyCopy, { color: theme.ink }]}>{recovery.message}</Text>
          <Pressable accessibilityRole="button" onPress={() => { void state.selectMobilityProfile(recovery.mobilityId!).catch(() => toast('通行方式切换失败。')); }} style={styles.recoveryLink}>
            <Text style={[styles.bodyCopy, { color: theme.ink, fontWeight: '800' }]}>切换 {state.mobilityProfiles.find((profile) => profile.id === recovery.mobilityId)?.name} →</Text>
          </Pressable>
        </View> : null}
        <View style={styles.queueBlock}><Text style={[styles.eyebrow, { color: theme.muted }]}>实测增加排队</Text>
          <View style={styles.queueRow}>{([10, 15, 20] as const).map((minutes) => <Pressable key={minutes} accessibilityRole="button" onPress={() => { void state.advanceTripExecution({ type: 'add_queue', minutes }).then(() => toast(`排队增加 ${minutes} 分钟已记录。`)).catch(() => toast('排队调整未保存。')); }} style={[styles.queueButton, { backgroundColor: theme.panel, borderColor: theme.borderOuter }]}>
            <Text style={[styles.queueText, { color: theme.ink }]}>+{minutes} 分</Text>
          </Pressable>)}</View>
          <Text style={[styles.bodyCopy, { color: theme.muted }]}>已等待 {handlingElapsed} 分钟 / 预计办理 {task?.service ?? activeStop?.estHandleMin ?? 0} 分钟</Text>
        </View>
        <ChamferButton title="办完了 · 前往下一站 →" onPress={() => { void routePress('complete_stop'); }} />
      </EndfieldPlate> : null}

      {execution.phase === 'finish' ? <EndfieldPlate kicker="// 行程收尾" status="ARRIVED" style={styles.phasePlate}>
        <Text style={[styles.finishTitle, { color: theme.ink }]}>已到教学楼 · 准备上课 ✓</Text>
        <Text style={[styles.bodyCopy, { color: theme.muted }]}>{campus.nodes.find((node) => node.id === telemetry.goalNodeId)?.name ?? execution.snapshot.goal} / {margin === null ? '余量待复核' : `还余 ${margin} 分钟`}</Text>
        <ChamferButton title="进入上课安静态" onPress={() => { void routePress('finish_trip'); }} />
      </EndfieldPlate> : null}

      {execution.phase === 'class' ? <ClassQuiet
        brief={brief}
        campus={campus}
        execution={execution}
        theme={theme}
        onExit={() => { void state.clearTripExecution().then(() => { setQuietEnded(true); toast('已结束安静态。'); }); }}
      /> : null}

      {execution.phase !== 'class' ? <CollapsibleDrawer title="站序与路径记录" count={`${execution.stops.length} 站`}>
        {execution.stops.length ? execution.stops.map((stop, index) => <View key={stop.stopId} style={[styles.stopRow, { borderColor: theme.line }]}>
          <RecordBadge label={String(index + 1).padStart(2, '0')} state={stop.status === 'cleared' ? 'complete' : index === execution.currentStopIndex ? 'current' : 'upcoming'} />
          <View style={styles.stopInfo}><Text numberOfLines={1} style={[styles.stopTitle, { color: theme.ink }]}>{stop.label}</Text>
            <Text numberOfLines={1} style={[styles.bodyCopy, { color: theme.muted }]}>{stop.placeName} / {stop.status === 'cleared' ? 'CLEARED' : stop.status.toUpperCase()}</Text></View>
          {stop.status === 'cleared' ? <Pressable accessibilityRole="button" onPress={() => { void routePress('undo_stop', stop.stopId); }} style={[styles.undoButton, { borderColor: theme.borderOuter }]}><Text style={[styles.eyebrow, { color: theme.ink }]}>撤回</Text></Pressable> : null}
        </View>) : <Text style={[styles.bodyCopy, { color: theme.muted }]}>本段直达教学楼，没有顺路站点。</Text>}
        <Text style={[styles.bodyCopy, { color: theme.muted }]}>实时路径 {remainingRoute.map((nodeId) => campus.nodes.find((node) => node.id === nodeId)?.code ?? nodeId).join(' → ') || '路线已完成'}</Text>
      </CollapsibleDrawer> : null}

      {execution.phase !== 'class' ? <CollapsibleDrawer title="校园地图与在途路线" count={state.prefsV2.mapView === '2d' ? '2D' : '2.5D'}>
        {renderMap(remainingRoute, telemetry.routeMinutes, mapFocus)}
        {renderMobilityBar()}
      </CollapsibleDrawer> : null}
    </>;
  };

  const renderQuietIdle = () => <ClassQuiet
    brief={brief}
    campus={state.activeCampusV2}
    execution={null}
    theme={theme}
    onExit={() => { setQuietEnded(true); toast('已结束安静态。'); }}
  />;

  return <ScreenEntrance variant="trip" motion={state.prefsV2.motion} replayKey={tripMode} style={[styles.screen, { backgroundColor: theme.paper }]}>
    <AppCommandHeader index="01" module="TRIP" title="时隙行程" />
    <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}
      contentContainerStyle={[styles.content, { backgroundColor: theme.paper }] }>
      <Pressable accessibilityRole="button" onPress={() => { setIncidentOpen(true); setIncidentText(''); setIncidentMinutes('20'); setNoticeText(''); }}
        style={[styles.incidentButton, { borderColor: theme.borderOuter, backgroundColor: theme.panel }]}>
        <SlotgridIcon name="bolt" size={16} color={theme.ink} />
        <Text style={[styles.incidentButtonText, { color: theme.ink }]}>⚡ 突发插单</Text>
        <Text style={[styles.eyebrow, { color: theme.muted }]}>本机审计</Text>
      </Pressable>
      {tripMode === 'idle' ? renderIdle()
        : tripMode === 'class' ? execution ? renderExecution() : renderQuietIdle()
          : renderExecution()}
      {message ? <Text accessibilityLiveRegion="polite" style={[styles.toast, { backgroundColor: theme.cmdBg, color: theme.cmdFg }]}>{message}</Text> : null}
    </ScrollView>

    <Modal visible={originPickerOpen} transparent animationType="slide" onRequestClose={() => setOriginPickerOpen(false)}>
      <ModalFrame theme={theme} title="选择当前建筑" subtitle="起点更改后立即重算净空窗和路径" onClose={() => setOriginPickerOpen(false)}>
        <ScrollView style={styles.pickerScroll}>
          {campus.nodes.map((node) => <Pressable key={node.id} accessibilityRole="button" onPress={() => { void chooseOrigin(node); }} style={[styles.pickerRow, { borderColor: theme.line }]}>
            <Text style={[styles.eyebrow, { color: theme.muted }]}>{node.code}</Text>
            <Text numberOfLines={1} style={[styles.pickerName, { color: theme.ink }]}>{node.name}</Text>
            <Text style={[styles.bodyCopy, { color: theme.muted }]}>{node.kind === 'teaching' ? '教学楼' : node.kind === 'depot' ? '驿站' : node.kind === 'canteen' ? '食堂' : node.kind === 'library' ? '图书馆' : '宿舍'}</Text>
          </Pressable>)}
        </ScrollView>
      </ModalFrame>
    </Modal>

    <Modal visible={Boolean(editorStop)} transparent animationType="slide" onRequestClose={() => setCredentialStopId(null)}>
      <ModalFrame theme={theme} title="编辑凭据" subtitle={editorStop?.placeName ?? ''} onClose={() => setCredentialStopId(null)}>
        <View style={styles.kindGrid}>{CREDENTIAL_KINDS.map(({ kind, label }) => <Pressable key={kind} accessibilityRole="button" accessibilityState={{ selected: credentialKind === kind }} onPress={() => setCredentialKind(kind)}
          style={[styles.kindChoice, { borderColor: credentialKind === kind ? theme.ink : theme.line, backgroundColor: credentialKind === kind ? theme.surfaceAlt : theme.panel }]}>
          <Text style={[styles.bodyCopy, { color: theme.ink, fontWeight: credentialKind === kind ? '800' : '600' }]}>{label}</Text>
        </Pressable>)}</View>
        {credentialKind !== 'plain' ? <TextInput value={credentialCode} onChangeText={setCredentialCode} placeholder="凭据编号" placeholderTextColor={theme.muted} autoCapitalize="characters" style={[styles.textField, { borderColor: theme.borderOuter, backgroundColor: theme.panel, color: theme.ink }]} /> : null}
        <TextInput value={credentialNote} onChangeText={setCredentialNote} placeholder="位置或事务备注" placeholderTextColor={theme.muted} style={[styles.textField, { borderColor: theme.borderOuter, backgroundColor: theme.panel, color: theme.ink }]} />
        {noticeText ? <Text style={[styles.bodyCopy, { color: theme.terracotta }]}>{noticeText}</Text> : null}
        <ChamferButton title="保存凭据" onPress={() => { void saveCredential(); }} />
      </ModalFrame>
    </Modal>

    <Modal visible={incidentOpen} transparent animationType="slide" onRequestClose={() => setIncidentOpen(false)}>
      <ModalFrame theme={theme} title="突发插单" subtitle="按本机校园路网复核恢复方案" onClose={() => setIncidentOpen(false)}>
        <View style={styles.phrases}>{INCIDENT_EXAMPLES.map((phrase) => <PhraseChip key={phrase} text={phrase} selected={incidentText === phrase} onPress={() => setIncidentText(phrase)} theme={theme} />)}
          {incidentPhrases.map((phrase) => <View key={phrase.id} style={styles.phrasePair}>
            <PhraseChip text={phrase.text} selected={incidentText === phrase.text} onPress={() => setIncidentText(phrase.text)} theme={theme} />
            {!phrase.builtin ? <Pressable accessibilityRole="button" accessibilityLabel={`删除${phrase.text}`} onPress={() => { void state.removeCustomPhrase(phrase.id); }} style={[styles.phraseDelete, { borderColor: theme.line }]}><Text style={[styles.bodyCopy, { color: theme.muted }]}>×</Text></Pressable> : null}
          </View>)}
          {phraseDraft ? <PhraseChip text={phraseDraft} selected={incidentText === phraseDraft} onPress={() => setIncidentText(phraseDraft)} theme={theme} /> : null}
        </View>
        <View style={styles.addPhraseRow}><TextInput value={phraseDraft} onChangeText={setPhraseDraft} placeholder="+ 自定义常用短语" placeholderTextColor={theme.muted} style={[styles.textField, styles.phraseInput, { borderColor: theme.borderOuter, backgroundColor: theme.panel, color: theme.ink }]} />
          <Pressable accessibilityRole="button" onPress={() => { if (phraseDraft.trim()) { void state.addCustomPhrase('incident', phraseDraft.trim()).then(() => setPhraseDraft('')).catch(() => setNoticeText('短语未保存。')); } }} style={[styles.phraseAdd, { backgroundColor: theme.surfaceAlt, borderColor: theme.borderOuter }]}><Text style={[styles.bodyCopy, { color: theme.ink, fontWeight: '800' }]}>添加</Text></Pressable>
        </View>
        <TextInput multiline value={incidentText} onChangeText={setIncidentText} placeholder="写下现场情况" placeholderTextColor={theme.muted} maxLength={160} style={[styles.textField, styles.incidentInput, { borderColor: theme.borderOuter, backgroundColor: theme.panel, color: theme.ink }]} />
        <View style={styles.estimateRow}><Text style={[styles.bodyCopy, { color: theme.muted }]}>额外耗时估算 / 分钟</Text>
          <View style={[styles.stepper, { borderColor: theme.borderOuter }]}>
            <Pressable accessibilityRole="button" accessibilityLabel="减少耗时十分钟" onPress={() => setIncidentMinutes(String(Math.max(0, Number(incidentMinutes || 0) - 10)))}><Text style={[styles.stepperText, { color: theme.ink }]}>−</Text></Pressable>
            <TextInput keyboardType="number-pad" value={incidentMinutes} onChangeText={setIncidentMinutes} style={[styles.stepperInput, { color: theme.ink }]} />
            <Pressable accessibilityRole="button" accessibilityLabel="增加耗时十分钟" onPress={() => setIncidentMinutes(String(Math.min(180, Number(incidentMinutes || 0) + 10)))}><Text style={[styles.stepperText, { color: theme.ink }]}>+</Text></Pressable>
          </View></View>
        {noticeText ? <Text style={[styles.bodyCopy, { color: theme.terracotta }]}>{noticeText}</Text> : null}
        <ChamferButton variant="secondary" title={busy ? '正在复核…' : '提交并生成 3 项恢复方案'} disabled={busy} onPress={() => { void submitIncident(); }} />
      </ModalFrame>
    </Modal>

    <Modal visible={Boolean(recoveryOptions)} transparent animationType="slide" onRequestClose={() => setRecoveryOptions(null)}>
      <ModalFrame theme={theme} title="选择恢复方案" subtitle="已审计本机路线、剩余事项与到课余量" onClose={() => setRecoveryOptions(null)}>
        {(recoveryOptions ?? []).map((option) => <Pressable key={option.action} accessibilityRole="button" accessibilityState={{ disabled: option.projectedMarginMin === null || busy }} disabled={option.projectedMarginMin === null || busy} onPress={() => { void applyRecovery(option); }} style={[styles.recoveryOption, { borderColor: option.projectedMarginMin === null ? theme.line : theme.borderOuter, opacity: option.projectedMarginMin === null ? 0.52 : 1 }]}>
          <Text style={[styles.eyebrow, { color: theme.muted }]}>{option.action === 'switch_fast_mobility' ? '01 / 提速' : option.action === 'defer_optional_to_pool' ? '02 / 顺延' : '03 / 直达'}</Text>
          <Text style={[styles.recoveryTitle, { color: theme.ink }]}>{option.title}</Text>
          <Text style={[styles.bodyCopy, { color: theme.muted }]}>{option.detail}</Text>
          {option.projectedMarginMin !== null ? <Text style={[styles.bodyCopy, { color: theme.ink, fontWeight: '800' }]}>预计余量 {option.projectedMarginMin} 分</Text> : null}
        </Pressable>)}
        {noticeText ? <Text style={[styles.bodyCopy, { color: theme.terracotta }]}>{noticeText}</Text> : null}
      </ModalFrame>
    </Modal>
  </ScreenEntrance>;
}

function findCourseNode(campus: ReturnType<typeof useAppState>['activeCampusV2'], place?: string): CampusNodeV2 | undefined {
  if (!place) return undefined;
  const normalized = place.trim().toLocaleLowerCase();
  return campus.nodes.find((node) => [node.name, node.code, ...node.aliases]
    .some((value) => value.trim().toLocaleLowerCase() === normalized));
}

function clockFromMinute(minutes: number): string {
  const hour = ((Math.floor(minutes / 60) % 24) + 24) % 24;
  const minute = ((Math.floor(minutes) % 60) + 60) % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function edgesForRoute(campus: ReturnType<typeof useAppState>['activeCampusV2'], route: string[]): string[] {
  const active = new Set<string>();
  for (let index = 1; index < route.length; index += 1) {
    const from = route[index - 1];
    const to = route[index];
    const edge = campus.edges.find((item) => (item.from === from && item.to === to) || (item.to === from && item.from === to));
    if (edge) active.add(edge.id);
  }
  return [...active];
}

function pendingReview(review: ReturnType<typeof useAppState>['pendingTripReview']): boolean {
  return Boolean(review);
}

function ReviewCard({ review, onConfirm, theme }: {
  review: NonNullable<ReturnType<typeof useAppState>['pendingTripReview']>;
  onConfirm: () => void;
  theme: ReturnType<typeof useThemeTokens>;
}) {
  const route = review.review;
  return <EndfieldPlate kicker="// 路线冲突复审" status="REVIEW">
    <Text style={[styles.sectionTitle, { color: theme.ink }]}>行程版本已更新</Text>
    <Text style={[styles.bodyCopy, { color: theme.muted }]}>{review.error ?? (route?.plan.status === 'ok' ? `重新计算到达 ${clockFromMinute(route.plan.arrival!)}` : route?.plan.reason ?? '请检查更新后的路线')}</Text>
    {route?.auditIssues.map((issue) => <Text key={issue} style={[styles.bodyCopy, { color: theme.terracotta }]}>{issue}</Text>)}
    <ChamferButton variant="secondary" title="确认更新路线" onPress={onConfirm} disabled={!route || route.plan.status !== 'ok' || route.auditIssues.length > 0} />
  </EndfieldPlate>;
}

function MarginSegments({ filled, color, muted }: { filled: number; color: string; muted: string }) {
  return <View accessibilityLabel={`时间余量 ${filled} 格，共 24 格`} style={styles.segments}>
    {Array.from({ length: 24 }, (_, index) => <View key={index} style={[styles.segment, { backgroundColor: index < filled ? color : muted }]} />)}
  </View>;
}

function Metric({ label, value, color }: { label: string; value: string; color: string }) {
  return <View style={styles.metric}>
    <Text numberOfLines={1} style={[styles.metricLabel, { color }]}>{label}</Text>
    <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7} style={[styles.metricValue, { color }]}>{value}</Text>
  </View>;
}

function CredentialCard({ title, code, note, showBarcode, theme, onEdit }: {
  title: string;
  code: string;
  note: string;
  showBarcode: boolean;
  theme: ReturnType<typeof useThemeTokens>;
  onEdit: () => void;
}) {
  return <View style={[styles.credentialCard, { borderColor: theme.line, backgroundColor: theme.surfaceAlt }]}>
    <View style={styles.credentialHeading}><View style={styles.credentialTitleRow}><SlotgridIcon name="route" size={17} color={theme.ink} /><Text style={[styles.credentialTitle, { color: theme.ink }]}>{title}</Text></View>
      <Pressable accessibilityRole="button" onPress={onEdit} hitSlop={8}><Text style={[styles.eyebrow, { color: theme.ink }]}>编辑凭据</Text></Pressable>
    </View>
    {code ? <Text selectable style={[styles.credentialCode, { color: theme.ink }]}>{code}</Text> : null}
    {showBarcode && code ? <Code39Barcode value={code} width={220} height={56} foreground={theme.ink} background={theme.panel} style={styles.barcode} /> : null}
    {note ? <Text numberOfLines={2} style={[styles.bodyCopy, { color: theme.muted }]}>{note}</Text> : null}
  </View>;
}

function ClassQuiet({ brief, campus, execution, theme, onExit }: {
  brief: StandbyBrief;
  campus: ReturnType<typeof useAppState>['activeCampusV2'];
  execution: ActiveTripExecution | null;
  theme: ReturnType<typeof useThemeTokens>;
  onExit: () => void;
}) {
  const course = brief.currentCourse ?? brief.nextCourse;
  const node = course ? findCourseNode(campus, course.place) : null;
  const progress = brief.classProgress;
  const remaining = brief.remainingClassMin;
  const next = brief.mode === 'class' ? brief.nextCourse : null;
  return <EndfieldPlate kicker="// 上课安静态" status="CLASS" style={styles.quietPlate}>
    <Text style={[styles.quietTitle, { color: theme.ink }]}>{course?.title ?? (execution ? '已抵达教学楼' : '当前没有课程')}</Text>
    <View style={[styles.progressTrack, { backgroundColor: theme.line }]}>
      <View style={[styles.progressFill, { backgroundColor: theme.ink, width: `${Math.max(0, Math.min(100, progress * 100))}%` }]} />
    </View>
    <View style={styles.quietMeta}><Text style={[styles.eyebrow, { color: theme.muted }]}>{brief.mode === 'class' ? '距下课' : '距开课'}</Text><Text style={[styles.quietClock, { color: theme.ink }]}>{brief.mode === 'class' ? `${remaining} 分钟` : brief.countdownMin === null ? '待上课' : `${brief.countdownMin} 分钟`}</Text></View>
    <View style={[styles.quietLocation, { borderColor: theme.line }]}>
      <Text style={[styles.eyebrow, { color: theme.muted }]}>当前锁定教学楼</Text>
      <Text style={[styles.quietLocationName, { color: theme.ink }]}>{node?.name ?? (execution ? campus.nodes.find((item) => item.id === execution.snapshot.goal)?.name : null) ?? '未指定'}</Text>
      <Text style={[styles.bodyCopy, { color: theme.muted }]}>{course?.room ?? ''}</Text>
    </View>
    <View style={[styles.quietLocation, { borderColor: theme.line }]}>
      <Text style={[styles.eyebrow, { color: theme.muted }]}>下节课预告</Text>
      <Text style={[styles.bodyCopy, { color: theme.ink }]}>{next ? `${clockFromMinute(next.time)} / ${next.title} / ${next.room ?? next.place}` : '今日课程已全部结束。'}</Text>
    </View>
    <Pressable accessibilityRole="button" onPress={onExit} style={[styles.quietExit, { borderColor: theme.borderOuter }]}>
      <Text style={[styles.bodyCopy, { color: theme.ink }]}>结束安静态</Text>
    </Pressable>
  </EndfieldPlate>;
}

function ModalFrame({ children, theme, title, subtitle, onClose }: {
  children: ReactNode;
  theme: ReturnType<typeof useThemeTokens>;
  title: string;
  subtitle: string;
  onClose: () => void;
}) {
  return <View style={[styles.modalBackdrop, { backgroundColor: '#00000099' }]}>
    <View style={[styles.modalSheet, { backgroundColor: theme.paper, borderColor: theme.borderOuter }]}>
      <View style={[styles.modalGrabber, { backgroundColor: theme.muted }]} />
      <View style={styles.modalHeading}><View style={styles.modalCopy}><Text style={[styles.sectionTitle, { color: theme.ink }]}>{title}</Text><Text numberOfLines={2} style={[styles.bodyCopy, { color: theme.muted }]}>{subtitle}</Text></View>
        <Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={onClose} style={[styles.modalClose, { borderColor: theme.borderOuter }]}><Text style={[styles.closeMark, { color: theme.ink }]}>×</Text></Pressable>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false} contentContainerStyle={styles.modalBody}>{children}</ScrollView>
    </View>
  </View>;
}

function PhraseChip({ text, selected, onPress, theme }: { text: string; selected: boolean; onPress: () => void; theme: ReturnType<typeof useThemeTokens> }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={onPress} style={[styles.phraseChip, { borderColor: selected ? theme.ink : theme.line, backgroundColor: selected ? theme.surfaceAlt : theme.panel }]}>
    <Text numberOfLines={1} style={[styles.bodyCopy, { color: theme.ink }]}>{text}</Text>
  </Pressable>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, minWidth: 0 },
  content: { paddingHorizontal: 15, paddingTop: 13, paddingBottom: 38, gap: 13, width: '100%', maxWidth: 620, alignSelf: 'center', flexGrow: 1 },
  incidentButton: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9, borderWidth: 1, paddingHorizontal: 11 },
  incidentButtonText: { fontSize: 13, fontWeight: '800' },
  guide: { borderWidth: 1, padding: 11, gap: 10 },
  guideTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  guideSteps: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  guideStep: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 35 },
  guideText: { fontSize: 11, fontWeight: '700' },
  closeMark: { fontSize: 24, lineHeight: 28, fontWeight: '400' },
  heroPlate: { gap: 10 },
  eyebrow: { fontFamily: 'Saira', fontSize: 10, fontWeight: '800', letterSpacing: 0.6 },
  nextCourseName: { fontSize: 28, lineHeight: 35, fontWeight: '900', letterSpacing: -0.35 },
  bodyCopy: { fontSize: 12, lineHeight: 18 },
  divider: { width: '100%', height: StyleSheet.hairlineWidth, marginVertical: 2 },
  freeRow: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: 8 },
  freeNumberBox: { flex: 1, minWidth: 0, gap: 1 },
  freeNumber: { fontFamily: 'Saira', fontSize: 51, fontWeight: '900', fontVariant: ['tabular-nums'], includeFontPadding: false },
  minuteUnit: { fontSize: 16, fontWeight: '700' },
  classCount: { alignItems: 'flex-end', gap: 3, paddingBottom: 7 },
  countNumber: { fontFamily: 'Saira', fontSize: 17, fontWeight: '800', fontVariant: ['tabular-nums'] },
  segments: { flexDirection: 'row', width: '100%', gap: 3, minHeight: 8 },
  segment: { flex: 1, minWidth: 0, height: 7 },
  originRow: { gap: 7, marginTop: 3 },
  originButton: { minHeight: 46, flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, paddingHorizontal: 10 },
  originLabel: { flex: 1, minWidth: 0, fontSize: 12, fontWeight: '700' },
  goalLine: { borderLeftWidth: 1, paddingLeft: 10, gap: 3 },
  goalName: { fontSize: 14, fontWeight: '800' },
  noticeBar: { flexDirection: 'row', alignItems: 'center', gap: 8, borderLeftWidth: 3, paddingHorizontal: 9, paddingVertical: 8 },
  noticeText: { flex: 1 },
  ctaGroup: { gap: 8, marginTop: 2 },
  mapWrap: { width: '100%', minWidth: 0 },
  mobilityScroll: { flexGrow: 0, marginHorizontal: -1 },
  mobilityRow: { flexDirection: 'row', gap: 7, paddingVertical: 2, paddingRight: 8 },
  mobilityChip: { minHeight: 43, borderWidth: 1, paddingHorizontal: 11, justifyContent: 'center', maxWidth: 210 },
  mobilityText: { fontFamily: 'Saira', fontSize: 11, fontWeight: '800' },
  telemetryPlate: { gap: 12 },
  telemetryHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  metricsRow: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth },
  metric: { flex: 1, minWidth: 0, paddingVertical: 8, paddingHorizontal: 4, gap: 3 },
  metricLabel: { fontSize: 10, fontWeight: '700' },
  metricValue: { fontFamily: 'Saira', fontSize: 18, fontWeight: '800', fontVariant: ['tabular-nums'] },
  phasePlate: { gap: 11 },
  stationTitle: { fontSize: 31, lineHeight: 38, fontWeight: '900', letterSpacing: -0.5 },
  credentialCard: { borderWidth: 1, padding: 11, gap: 9 },
  credentialHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  credentialTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 },
  credentialTitle: { fontSize: 13, fontWeight: '800', flexShrink: 1 },
  credentialCode: { fontFamily: 'Saira', fontSize: 28, fontWeight: '900', fontVariant: ['tabular-nums'], letterSpacing: 0.7 },
  barcode: { alignSelf: 'flex-start', maxWidth: '100%' },
  driftAlert: { borderLeftWidth: 3, padding: 10, gap: 5 },
  driftTitle: { fontSize: 12, fontWeight: '800', lineHeight: 18 },
  recoveryCard: { borderWidth: 1, padding: 10, gap: 7 },
  recoveryLink: { alignSelf: 'flex-start', minHeight: 42, justifyContent: 'center' },
  queueBlock: { gap: 8 },
  queueRow: { flexDirection: 'row', gap: 7 },
  queueButton: { flex: 1, minWidth: 0, minHeight: 45, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  queueText: { fontSize: 12, fontWeight: '800' },
  finishTitle: { fontSize: 24, lineHeight: 32, fontWeight: '900' },
  stopRow: { minHeight: 56, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 8, flexDirection: 'row', alignItems: 'center', gap: 8 },
  stopInfo: { flex: 1, minWidth: 0, gap: 2 },
  stopTitle: { fontSize: 13, fontWeight: '800' },
  undoButton: { borderWidth: 1, minWidth: 51, minHeight: 39, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 5 },
  quietPlate: { gap: 12 },
  quietTitle: { fontSize: 27, lineHeight: 35, fontWeight: '900' },
  progressTrack: { width: '100%', height: 7 },
  progressFill: { height: '100%' },
  quietMeta: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  quietClock: { fontFamily: 'Saira', fontSize: 22, fontWeight: '800', fontVariant: ['tabular-nums'] },
  quietLocation: { borderLeftWidth: 1, paddingLeft: 10, gap: 5 },
  quietLocationName: { fontSize: 16, fontWeight: '800' },
  quietExit: { alignSelf: 'flex-start', minHeight: 44, borderWidth: 1, justifyContent: 'center', paddingHorizontal: 12 },
  sectionTitle: { fontSize: 16, lineHeight: 22, fontWeight: '800' },
  toast: { alignSelf: 'center', paddingHorizontal: 13, paddingVertical: 9, fontSize: 12, fontWeight: '700' },
  modalBackdrop: { flex: 1, justifyContent: 'flex-end' },
  modalSheet: { maxHeight: '84%', minHeight: 250, borderTopWidth: 1, borderLeftWidth: 1, borderRightWidth: 1, paddingTop: 9, paddingHorizontal: 15, paddingBottom: 18, gap: 11 },
  modalGrabber: { width: 35, height: 3, alignSelf: 'center' },
  modalHeading: { minHeight: 51, flexDirection: 'row', alignItems: 'center', gap: 12 },
  modalCopy: { flex: 1, gap: 2 },
  modalClose: { width: 43, height: 43, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  modalBody: { gap: 10, paddingBottom: 5 },
  pickerScroll: { maxHeight: 380 },
  pickerRow: { minHeight: 54, borderTopWidth: StyleSheet.hairlineWidth, flexDirection: 'row', alignItems: 'center', gap: 9 },
  pickerName: { flex: 1, minWidth: 0, fontSize: 13, fontWeight: '800' },
  kindGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  kindChoice: { minWidth: '47%', flexGrow: 1, minHeight: 46, borderWidth: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 7 },
  textField: { minHeight: 46, borderWidth: 1, paddingHorizontal: 10, fontSize: 13 },
  phrases: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  phraseChip: { minHeight: 38, borderWidth: 1, paddingHorizontal: 9, justifyContent: 'center', maxWidth: '100%' },
  phrasePair: { flexDirection: 'row', alignItems: 'center', gap: 3, maxWidth: '100%' },
  phraseDelete: { minWidth: 32, height: 34, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  addPhraseRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  phraseInput: { flex: 1, minWidth: 0 },
  phraseAdd: { minWidth: 56, minHeight: 46, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  incidentInput: { minHeight: 69, textAlignVertical: 'top', paddingTop: 10 },
  estimateRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  stepper: { minHeight: 40, flexDirection: 'row', alignItems: 'center', borderWidth: 1 },
  stepperText: { width: 38, textAlign: 'center', fontSize: 22, fontWeight: '700' },
  stepperInput: { width: 41, textAlign: 'center', fontFamily: 'Saira', fontSize: 16, fontWeight: '800' },
  recoveryOption: { borderWidth: 1, padding: 11, gap: 6 },
  recoveryTitle: { fontSize: 15, fontWeight: '800' },
});
