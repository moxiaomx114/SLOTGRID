import * as Crypto from 'expo-crypto';
import { File } from 'expo-file-system';
import { Link } from 'expo-router';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Alert,
  AppState,
  Linking,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';

import { runCampusMapperAgent, runScheduleAgentWithLlm, clearMobileLlmKey, loadLlmProviderConfig, saveLlmProviderConfig, testLlmConnection } from '@/src/data/mobile-llm';
import { loadCredentials } from '@/src/data/sync-client';
import { DEFAULT_MODEL } from '@/src/domain/openai-compatible';
import { listEpisodicSamples } from '@/src/data/v2-store';
import type {
  AppPrefsV2,
  CampusEdgeV2,
  CampusNodeV2,
  CampusProfileV2,
  EdgeAttr,
  ManualCourseInput,
  MemoryScope,
  MobilityProfile,
  MotionLevel,
  PressureLevel,
} from '@/src/domain/contracts';
import { summarizeL3Budget } from '@/src/domain/evolution-v2';
import { ScreenEntrance } from '@/src/ui/motion';
import { addBuildingToCampus, exportCampusV2ShareJson, importCampusV2ShareJson, removeBuildingFromCampus, setEdgeAttr, toggleEdgeBetweenNodes, updateBuildingInCampus } from '@/src/domain/campus-v2';
import { effectivePeriodPairs, findPeriodTemplate, PERIOD_TEMPLATES } from '@/src/domain/custom-campus';
import { createCustomMobilityProfile, ratioToSpeed, speedToRatio } from '@/src/domain/mobility-v2';
import type { ScheduleCourse } from '@/src/domain/schedule-intelligence';
import { createManualCourse, parseScheduleFileContent, parseScheduleXlsxBytes, upsertManualCourseInCatalog } from '@/src/domain/schedule-file';
import { formatClock, parseClock } from '@/src/domain/time';
import { useAppState, useThemeTokens } from '@/src/state/app-state';
import { CampusMapEditor } from '@/src/ui/campus-topology';
import { Card, ChoicePill, LabeledInput, PageTitle, SectionHeading } from '@/src/ui/primitives';
import { AccordionItem, AppCommandHeader, ChamferButton, SegmentBar } from '@/src/ui/endfield-primitives';
import type { ThemeTokens } from '@/src/ui/theme';

const FILL_RATIOS: { value: PressureLevel; label: string }[] = [
  { value: 'relaxed', label: '松弛 · 50%' },
  { value: 'balanced', label: '均衡 · 65%' },
  { value: 'sprint', label: '冲刺 · 85%' },
];

const MOTION_LEVELS: { value: MotionLevel; label: string }[] = [
  { value: 'full', label: '完整' },
  { value: 'calm', label: '精简' },
  { value: 'off', label: '关闭' },
];

const MAP_KINDS: { value: CampusNodeV2['kind']; label: string }[] = [
  { value: 'teaching', label: '教学楼' },
  { value: 'dorm', label: '宿舍' },
  { value: 'library', label: '图书馆' },
  { value: 'canteen', label: '食堂' },
  { value: 'depot', label: '服务点' },
];

const EDGE_ATTRIBUTES: { value: EdgeAttr; label: string }[] = [
  { value: 'normal', label: '常规' },
  { value: 'stairs', label: '台阶' },
  { value: 'blocked', label: '封路' },
];

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

function localDateText(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function mondayDateText(): string {
  const date = new Date();
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return localDateText(date);
}

function shiftDate(months: number): string {
  const date = new Date();
  date.setMonth(date.getMonth() + months);
  return localDateText(date);
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function cleanShortCode(value: string): string {
  return value.trim().toUpperCase().replace(/[^\p{L}\p{N}-]/gu, '-').replace(/^-+|-+$/g, '').slice(0, 16);
}

export default function ProfileScreen() {
  const {
    prefsV2,
    updatePrefsV2,
    setThemeMode,
    campusesV2,
    activeCampusV2,
    selectCampusV2,
    saveCampusV2,
    updateActiveCampusV2,
    mobilityProfiles,
    activeMobilityProfile,
    selectMobilityProfile,
    upsertMobilityProfileV2,
    deleteMobilityProfileV2,
    restRules,
    updateRestRules,
    l3Memories,
    evolutionProposals,
    resolveEvolutionProposal,
    runEvolutionAnalysis,
    upsertL3MemoryV2,
    removeL3MemoryV2,
    clearL3MemoriesV2,
    offlineReminders,
    syncOfflineRemindersNow,
    customPhrases,
    addCustomPhrase,
    removeCustomPhrase,
    courseCatalog,
    saveCourseCatalog,
    removeCourseAt,
    exportPersonalBackupJson,
    importPersonalBackupJson,
    v2Ready,
    v2Error,
    episodicSampleCount,
    syncStatus,
    syncError,
    conflictCount,
    syncNow,
    unpair,
  } = useAppState();
  const theme = useThemeTokens();
  const styles = makeStyles(theme);

  const [openIndex, setOpenIndex] = useState(-1);
  const [l3Topic, setL3Topic] = useState('');
  const [l3Text, setL3Text] = useState('');
  const [l3Scope, setL3Scope] = useState<MemoryScope>('PLANNER');
  const [evolutionBusy, setEvolutionBusy] = useState(false);
  const [evolutionMessage, setEvolutionMessage] = useState('');
  const l3Budget = useMemo(() => summarizeL3Budget(l3Memories), [l3Memories]);
  const [notificationPermission, setNotificationPermission] = useState<'unknown' | 'granted' | 'denied' | 'blocked'>('unknown');
  const [notificationMessage, setNotificationMessage] = useState('');
  const [providerKey, setProviderKey] = useState('');
  const [providerBaseUrl, setProviderBaseUrl] = useState('https://api.deepseek.com/chat/completions');
  const [providerModel, setProviderModel] = useState(DEFAULT_MODEL);
  const [hasProviderKey, setHasProviderKey] = useState(false);
  const [providerBusy, setProviderBusy] = useState(false);
  const [providerMessage, setProviderMessage] = useState('');

  const [schoolName, setSchoolName] = useState(activeCampusV2.school);
  const [campusName, setCampusName] = useState(activeCampusV2.name);
  const [campusShort, setCampusShort] = useState(activeCampusV2.short);
  const [commonPlaces, setCommonPlaces] = useState('');
  const [mapBusy, setMapBusy] = useState(false);
  const [mapMessage, setMapMessage] = useState('');
  const [campusJson, setCampusJson] = useState('');
  const [newBuildingName, setNewBuildingName] = useState('');
  const [newBuildingKind, setNewBuildingKind] = useState<CampusNodeV2['kind']>('teaching');
  const [edgeFromId, setEdgeFromId] = useState('');
  const [edgeToId, setEdgeToId] = useState('');
  const [edgeAttribute, setEdgeAttribute] = useState<EdgeAttr>('normal');

  const [sourceText, setSourceText] = useState('');
  const [sourceName, setSourceName] = useState('schedule.txt');
  const [termStart, setTermStart] = useState(mondayDateText());
  const [periodShiftText, setPeriodShiftText] = useState(String(prefsV2.periodShiftMin));
  const [minGapText, setMinGapText] = useState(String(prefsV2.minGapThresholdMin));
  const [schedulePreview, setSchedulePreview] = useState<{ courses: ScheduleCourse[]; conflicts: ScheduleCourse[][]; unmapped: string[] } | null>(null);
  const [scheduleMessage, setScheduleMessage] = useState('');
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [manualTitle, setManualTitle] = useState('');
  const [manualWeekdays, setManualWeekdays] = useState<number[]>([1]);
  const [manualStart, setManualStart] = useState('08:00');
  const [manualEnd, setManualEnd] = useState('08:45');
  const [manualPlace, setManualPlace] = useState(activeCampusV2.nodes[0]?.name ?? '');
  const [manualRoom, setManualRoom] = useState('');
  const [manualFrom, setManualFrom] = useState(mondayDateText());
  const [manualTo, setManualTo] = useState(shiftDate(5));
  const [lunchStart, setLunchStart] = useState(restRules.lunchStart);
  const [lunchEnd, setLunchEnd] = useState(restRules.lunchEnd);
  const [quietStart, setQuietStart] = useState(restRules.quietStart);
  const [quietEnd, setQuietEnd] = useState(restRules.quietEnd);
  const [restMessage, setRestMessage] = useState('');

  const [mobilityEditorId, setMobilityEditorId] = useState<string | null>(null);
  const [mobilityName, setMobilityName] = useState('');
  const [mobilityShort, setMobilityShort] = useState('');
  const [mobilitySpeed, setMobilitySpeed] = useState('4.8');
  const [mobilityRatio, setMobilityRatio] = useState('1');
  const [mobilityOverhead, setMobilityOverhead] = useState('0');
  const [mobilityStairs, setMobilityStairs] = useState(true);
  const [mobilityMessage, setMobilityMessage] = useState('');
  const [calibrationSamples, setCalibrationSamples] = useState<Awaited<ReturnType<typeof listEpisodicSamples>>>([]);

  const [backupJson, setBackupJson] = useState('');
  const [backupMessage, setBackupMessage] = useState('');
  const [pairMessage, setPairMessage] = useState('');
  const [customPhraseText, setCustomPhraseText] = useState('');

  const pendingProposalCount = evolutionProposals.filter((proposal) => proposal.status === 'pending').length;
  const activePeriodTemplate = prefsV2.season === 'winter' ? '冬令时' : '夏令时';
  const mobilityRecords = mobilityProfiles;
  const eligibleSamples = useMemo(() => calibrationSamples.filter((sample) =>
    sample.kind === 'travel' && sample.mobilityId === activeMobilityProfile.id
      && !sample.isIncident && !sample.isOutlier && sample.expectedMin > 0 && sample.actualMin > 0,
  ), [activeMobilityProfile.id, calibrationSamples]);

  useEffect(() => {
    void loadLlmProviderConfig().then((config) => {
      setHasProviderKey(config.hasApiKey);
      setProviderBaseUrl(config.baseUrl);
      setProviderModel(config.model);
    }).catch(() => setHasProviderKey(false));
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active' || Platform.OS !== 'android' || Number(Platform.Version) < 33) return;
      const permission = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
      if (!permission) return;
      void PermissionsAndroid.check(permission)
        .then((granted) => setNotificationPermission(granted ? 'granted' : 'denied'))
        .catch(() => setNotificationPermission('denied'));
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'android' || Number(Platform.Version) < 33) {
      setNotificationPermission('granted');
      return;
    }
    const permission = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
    if (!permission) return;
    void PermissionsAndroid.check(permission)
      .then((granted) => setNotificationPermission(granted ? 'granted' : 'denied'))
      .catch(() => setNotificationPermission('denied'));
  }, []);

  useEffect(() => {
    void listEpisodicSamples().then(setCalibrationSamples).catch(() => setCalibrationSamples([]));
  }, [episodicSampleCount]);

  useEffect(() => {
    setSchoolName(activeCampusV2.school);
    setCampusName(activeCampusV2.name);
    setCampusShort(activeCampusV2.short);
    setManualPlace(activeCampusV2.nodes[0]?.name ?? '');
    setSchedulePreview(null);
    setMapMessage('');
  }, [activeCampusV2.id, activeCampusV2.school, activeCampusV2.name, activeCampusV2.short]);

  useEffect(() => {
    setPeriodShiftText(String(prefsV2.periodShiftMin));
    setMinGapText(String(prefsV2.minGapThresholdMin));
  }, [prefsV2.periodShiftMin, prefsV2.minGapThresholdMin]);

  useEffect(() => {
    setLunchStart(restRules.lunchStart);
    setLunchEnd(restRules.lunchEnd);
    setQuietStart(restRules.quietStart);
    setQuietEnd(restRules.quietEnd);
  }, [restRules.lunchStart, restRules.lunchEnd, restRules.quietStart, restRules.quietEnd]);

  async function requestNotificationAccess() {
    if (Platform.OS !== 'android' || Number(Platform.Version) < 33) {
      setNotificationPermission('granted');
      setNotificationMessage('当前系统不需要 Android 13+ 通知权限。');
      return;
    }
    const permission = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
    if (!permission) return;
    try {
      const result = await PermissionsAndroid.request(permission, {
        title: '允许课程提醒通知',
        message: '授权后可接收课程和行程提醒。',
        buttonPositive: '允许',
        buttonNegative: '暂不',
      });
      const granted = result === PermissionsAndroid.RESULTS.GRANTED;
      const blocked = result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN;
      setNotificationPermission(granted ? 'granted' : blocked ? 'blocked' : 'denied');
      setNotificationMessage(granted ? '通知权限已开启。' : blocked ? '请在系统设置中为 SLOTGRID 开启通知权限。' : '通知权限尚未开启。');
      await updatePrefsV2({ notifications: granted });
    } catch (error) {
      setNotificationMessage(errorText(error, '通知授权未能完成。'));
    }
  }

  async function openSystemSettings() {
    await Linking.openSettings().catch((error) => setNotificationMessage(errorText(error, '无法打开系统设置。')));
  }

  async function saveRestTime(key: 'lunchStart' | 'lunchEnd' | 'quietStart' | 'quietEnd', value: string) {
    if (parseClock(value) === null) {
      setRestMessage('请输入有效的 24 小时时间，例如 12:00。');
      return;
    }
    try {
      await updateRestRules({ [key]: value });
      setRestMessage('休息时段已保存到本机。');
    } catch (error) {
      setRestMessage(errorText(error, '休息时段保存失败。'));
    }
  }

  async function loadScheduleFile() {
    try {
      const selection = await File.pickFileAsync({ mimeTypes: [
        'text/csv', 'text/calendar', 'text/plain', 'application/json', 'application/octet-stream',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ] });
      if (selection.canceled) return;

      const file = selection.result;
      const filename = file.name;
      setSourceName(filename);
      setSchedulePreview(null);

      if (filename.toLocaleLowerCase().endsWith('.xlsx')) {
        setSourceText('');
        const bytes = await file.bytes();
        setSchedulePreview(parseScheduleXlsxBytes(filename, bytes, scheduleOptions()));
        setScheduleMessage('已载入 ' + filename + ' 并完成 XLSX 本机预检，可检查地点和时间冲突后保存。');
        return;
      }

      const sourceText = await file.text();
      setSourceText(sourceText);
      setScheduleMessage('已载入 ' + filename + '。选择“本地解析”进行预检。');
    } catch (error) {
      setScheduleMessage(errorText(error, '无法读取课表文件。可直接粘贴内容后继续。'));
    }
  }

  function scheduleOptions() {
    const periodPairs = effectivePeriodPairs(activeCampusV2.periodSchedule, prefsV2.season, prefsV2.periodShiftMin);
    return {
      termStart,
      templateId: activeCampusV2.periodSchedule.id,
      periods: periodPairs,
      catalog: courseCatalog,
      buildings: activeCampusV2.nodes,
    };
  }

  async function parseScheduleLocally() {
    if (!sourceText.trim()) {
      setScheduleMessage('请选择课表文件或粘贴内容。');
      return;
    }
    setScheduleBusy(true);
    try {
      const text = sourceText.trimStart();
      const filename = text.startsWith('{') || text.startsWith('[') ? 'pasted-schedule.json'
        : text.startsWith('BEGIN:VCALENDAR') ? 'pasted-schedule.ics'
          : sourceName;
      setSchedulePreview(parseScheduleFileContent(filename, sourceText, scheduleOptions()));
      setScheduleMessage('本机预检完成，可检查地点和时间冲突后保存。');
    } catch (error) {
      setScheduleMessage(errorText(error, '课表解析失败。'));
    } finally {
      setScheduleBusy(false);
    }
  }

  async function parseScheduleWithAI() {
    if (!sourceText.trim()) {
      setScheduleMessage('请选择课表文件或粘贴内容。');
      return;
    }
    setScheduleBusy(true);
    try {
      const result = await runScheduleAgentWithLlm(sourceText, termStart, {
        name: activeCampusV2.name,
        places: activeCampusV2.nodes.flatMap((node) => [node.name, ...node.aliases]),
      });
      setSchedulePreview({
        courses: result.data.courses,
        conflicts: result.data.conflicts,
        unmapped: result.data.discoveredBuildings.filter((name) => !activeCampusV2.nodes.some((node) => node.name === name || node.aliases.includes(name))),
      });
      setScheduleMessage(result.data.summary + ' · ' + result.latencyMs + 'ms');
    } catch (error) {
      setScheduleMessage(errorText(error, 'AI 课表解析失败。'));
    } finally {
      setScheduleBusy(false);
    }
  }

  async function confirmSchedule() {
    if (!schedulePreview || schedulePreview.courses.length === 0 || schedulePreview.conflicts.length > 0) return;
    try {
      await saveCourseCatalog(schedulePreview.courses);
      setScheduleMessage('课表已保存到本机。');
      setSchedulePreview(null);
    } catch (error) {
      setScheduleMessage(errorText(error, '保存课表失败。'));
    }
  }

  function updatePeriodTemplate(value: string) {
    const template = findPeriodTemplate(value);
    if (!template) return;
    void updateActiveCampusV2({ periodSchedule: { ...template, periods: template.periods.map((period) => ({ ...period })) } })
      .then(() => setScheduleMessage(template.name + ' 已保存到当前校区。'))
      .catch((error) => setScheduleMessage(errorText(error, '保存作息节次失败。')));
  }

  async function addCourseManually() {
    const input: ManualCourseInput = {
      title: manualTitle,
      place: manualPlace,
      room: manualRoom,
      weekday: manualWeekdays[0] ?? 1,
      startTime: manualStart,
      endTime: manualEnd,
      validFrom: manualFrom,
      validTo: manualTo,
      delivery: 'offline',
    };
    if (!manualTitle.trim() || !manualPlace.trim() || manualWeekdays.length === 0) {
      setScheduleMessage('请填写课程名称、地点和至少一个上课日。');
      return;
    }
    try {
      const updatedCatalog = manualWeekdays.reduce((catalog, weekday) => upsertManualCourseInCatalog(
        catalog,
        createManualCourse({ ...input, weekday }),
      ), courseCatalog);
      await saveCourseCatalog(updatedCatalog);
      setManualTitle('');
      setManualRoom('');
      setScheduleMessage('手动课程已加入本机课表。');
    } catch (error) {
      setScheduleMessage(errorText(error, '无法添加手动课程。'));
    }
  }

  async function saveCampusMetadata() {
    try {
      await updateActiveCampusV2({
        school: schoolName.trim() || activeCampusV2.school,
        name: campusName.trim() || activeCampusV2.name,
        short: cleanShortCode(campusShort) || activeCampusV2.short,
        updatedAt: new Date().toISOString(),
      });
      setMapMessage('学校、校区和短码已保存到本机。');
    } catch (error) {
      setMapMessage(errorText(error, '保存校区信息失败。'));
    }
  }

  function campusWithPatch(update: (campus: CampusProfileV2) => CampusProfileV2) {
    try {
      void saveCampusV2(update(activeCampusV2)).catch((error) => setMapMessage(errorText(error, '保存路网失败。')));
    } catch (error) {
      setMapMessage(errorText(error, '无法更新路网。'));
    }
  }

  async function buildCampusWithAI() {
    const school = schoolName.trim();
    const name = campusName.trim();
    const short = cleanShortCode(campusShort);
    if (!school || !name || !short || !commonPlaces.trim()) {
      setMapMessage('请填写学校、校区、短码和常去地点。');
      return;
    }
    setMapBusy(true);
    try {
      const result = await runCampusMapperAgent({ schoolName: school + ' ' + name, promptText: commonPlaces });
      const id = 'custom-' + Crypto.randomUUID();
      let campus: CampusProfileV2 = {
        ...activeCampusV2,
        id,
        school,
        name,
        short,
        defaultStartNodeId: '',
        defaultGoalNodeId: '',
        nodes: [],
        edges: [],
        builtin: false,
        updatedAt: new Date().toISOString(),
      };
      for (const [index, place] of result.data.places.entries()) {
        const kinds: Record<string, CampusNodeV2['kind']> = {
          teaching: 'teaching', dorm: 'dorm', food: 'canteen', parcel: 'depot', gate: 'depot', other: 'library',
        };
        const x = 40 + (index % 4) * 90;
        const y = 36 + (Math.floor(index / 4) % 2) * 120;
        campus = addBuildingToCampus(campus, {
          name: place.name,
          kind: kinds[place.kind] ?? 'teaching',
          x,
          y,
          aliases: place.aliases,
        }, { autoConnectNearest: 0 });
      }
      const nodeIdByName = new Map(campus.nodes.map((node) => [node.name, node.id]));
      const edges: CampusEdgeV2[] = result.data.edges.flatMap((edge, index) => {
        const from = nodeIdByName.get(edge.from);
        const to = nodeIdByName.get(edge.to);
        if (!from || !to || from === to || !Number.isInteger(edge.walkMinutes) || edge.walkMinutes < 1) return [];
        return [{ id: 'ai-road-' + index + '-' + from + '-' + to, from, to, walkMin: edge.walkMinutes, attr: 'normal', label: edge.from + ' — ' + edge.to }];
      });
      campus = {
        ...campus,
        edges,
        defaultStartNodeId: campus.nodes.find((node) => node.kind === 'dorm')?.id ?? campus.nodes[0]?.id ?? '',
        defaultGoalNodeId: campus.nodes.find((node) => node.kind === 'teaching')?.id ?? campus.nodes.at(-1)?.id ?? '',
        updatedAt: new Date().toISOString(),
      };
      await saveCampusV2(campus);
      await selectCampusV2(campus.id);
      setCampusJson(exportCampusV2ShareJson(campus));
      setMapMessage(result.data.summary + ' · ' + result.latencyMs + 'ms');
    } catch (error) {
      setMapMessage(errorText(error, 'AI 路网生成失败。'));
    } finally {
      setMapBusy(false);
    }
  }

  async function importCampusJson(value = campusJson) {
    try {
      const imported = importCampusV2ShareJson(value);
      const existing = campusesV2.find((campus) => campus.id === imported.id);
      const record = { ...imported, id: existing?.builtin ? 'imported-' + Crypto.randomUUID() : imported.id, builtin: false };
      await saveCampusV2(record);
      await selectCampusV2(record.id);
      setCampusJson(exportCampusV2ShareJson(record));
      setMapMessage('脱敏校园路网已导入本机。');
    } catch (error) {
      setMapMessage(errorText(error, '校园 JSON 导入失败。'));
    }
  }

  async function pickCampusJson() {
    try {
      const selection = await File.pickFileAsync({ mimeTypes: ['application/json', 'text/json', 'text/plain'] });
      if (selection.canceled) return;
      const text = await selection.result.text();
      setCampusJson(text);
      await importCampusJson(text);
    } catch (error) {
      setMapMessage(errorText(error, '无法读取校园 JSON 文件。'));
    }
  }

  async function shareCampusJson() {
    try {
      const value = exportCampusV2ShareJson(activeCampusV2);
      setCampusJson(value);
      await Share.share({ title: '脱敏校园路网 JSON', message: value });
    } catch (error) {
      setMapMessage(errorText(error, '校园路网导出失败。'));
    }
  }

  function beginMobilityEdit(profile: MobilityProfile | null) {
    setMobilityEditorId(profile?.id ?? 'new');
    setMobilityName(profile?.name ?? '');
    setMobilityShort(profile?.short ?? '');
    setMobilitySpeed(String(profile?.speedKmh ?? 4.8));
    setMobilityRatio(String(profile?.ratio ?? 1));
    setMobilityOverhead(String(profile?.overheadMin ?? 0));
    setMobilityStairs(profile?.allowStairs ?? false);
    setMobilityMessage('');
  }

  function editMobilitySpeed(value: string) {
    setMobilitySpeed(value);
    const speed = Number(value);
    if (Number.isFinite(speed) && speed > 0) setMobilityRatio(speedToRatio(speed).toFixed(3));
  }

  function editMobilityRatio(value: string) {
    setMobilityRatio(value);
    const ratio = Number(value);
    if (Number.isFinite(ratio) && ratio > 0) setMobilitySpeed(ratioToSpeed(ratio).toFixed(2));
  }

  async function saveMobilityEdit() {
    try {
      const old = mobilityEditorId && mobilityEditorId !== 'new'
        ? mobilityRecords.find((profile) => profile.id === mobilityEditorId)
        : undefined;
      const profile = createCustomMobilityProfile({
        id: old?.id,
        name: mobilityName,
        short: mobilityShort,
        speedKmh: Number(mobilitySpeed),
        overheadMin: Number(mobilityOverhead),
        allowStairs: mobilityStairs,
      });
      await upsertMobilityProfileV2(old?.builtin ? { ...profile, id: old.id, builtin: true } : profile);
      setMobilityEditorId(null);
      setMobilityMessage('通行方式已保存。');
    } catch (error) {
      setMobilityMessage(errorText(error, '通行方式保存失败。'));
    }
  }

  async function calibrateMobility() {
    if (eligibleSamples.length < 3) {
      setMobilityMessage('至少需要 3 条有效通行样本。突发样本和离群值不参与校准。');
      return;
    }
    const meanRatio = eligibleSamples.reduce((sum, sample) => sum + sample.expectedMin / sample.actualMin, 0) / eligibleSamples.length;
    const speedKmh = activeMobilityProfile.speedKmh * meanRatio;
    try {
      await upsertMobilityProfileV2({
        ...activeMobilityProfile,
        speedKmh,
        ratio: speedToRatio(speedKmh),
      });
      setMobilityMessage('根据 ' + eligibleSamples.length + ' 条合格样本更新了速度。');
    } catch (error) {
      setMobilityMessage(errorText(error, '速度校准失败。'));
    }
  }

  async function saveProviderConfig() {
    setProviderBusy(true);
    try {
      await saveLlmProviderConfig({
        ...(providerKey.trim() ? { apiKey: providerKey } : {}),
        baseUrl: providerBaseUrl,
        model: providerModel,
      });
      const config = await loadLlmProviderConfig();
      setHasProviderKey(config.hasApiKey);
      setProviderKey('');
      setProviderMessage('接口配置已保存到本机，API Key 使用系统安全存储。');
    } catch (error) {
      setProviderMessage(errorText(error, '模型配置保存失败。'));
    } finally {
      setProviderBusy(false);
    }
  }

  async function probeProvider() {
    setProviderBusy(true);
    try {
      await saveLlmProviderConfig({ ...(providerKey.trim() ? { apiKey: providerKey } : {}), baseUrl: providerBaseUrl, model: providerModel });
      const result = await testLlmConnection();
      setHasProviderKey((await loadLlmProviderConfig()).hasApiKey);
      setProviderKey('');
      setProviderMessage((result.ok ? '连接正常' : '连接失败') + ' · ' + result.model + ' · ' + result.latencyMs + 'ms · ' + result.message);
    } catch (error) {
      setProviderMessage(errorText(error, '模型连接测试失败。'));
    } finally {
      setProviderBusy(false);
    }
  }

  async function clearProviderKey() {
    try {
      await clearMobileLlmKey();
      setHasProviderKey(false);
      setProviderKey('');
      setProviderMessage('本机 API Key 已清除。');
    } catch (error) {
      setProviderMessage(errorText(error, '清除 API Key 失败。'));
    }
  }

  async function exportPersonalBackup() {
    try {
      const value = await exportPersonalBackupJson();
      setBackupJson(value);
      setBackupMessage('完整个人数据快照已生成，可使用系统分享或下方 JSON 恢复。');
      await Share.share({ title: 'SLOTGRID 个人数据快照', message: value });
    } catch (error) {
      setBackupMessage(errorText(error, '个人快照导出失败。'));
    }
  }

  async function restorePersonalBackup(value = backupJson) {
    if (!value.trim()) {
      setBackupMessage('请先选择快照文件或粘贴 JSON。');
      return;
    }
    Alert.alert('恢复个人快照', '恢复操作将以此快照替换对应的本机 SLOTGRID 数据。', [
      { text: '取消', style: 'cancel' },
      {
        text: '恢复',
        onPress: () => {
          void importPersonalBackupJson(value)
            .then(() => setBackupMessage('个人快照已恢复到本机。'))
            .catch((error) => setBackupMessage(errorText(error, '个人快照恢复失败。')));
        },
      },
    ]);
  }

  async function pickBackupFile() {
    try {
      const selection = await File.pickFileAsync({ mimeTypes: ['application/json', 'text/json', 'text/plain'] });
      if (selection.canceled) return;
      const value = await selection.result.text();
      setBackupJson(value);
      await restorePersonalBackup(value);
    } catch (error) {
      setBackupMessage(errorText(error, '无法读取个人快照文件。'));
    }
  }

  async function addPhrase() {
    try {
      await addCustomPhrase('incident', customPhraseText);
      setCustomPhraseText('');
      setProviderMessage('突发短语已保存到本机。');
    } catch (error) {
      setProviderMessage(errorText(error, '短语保存失败。'));
    }
  }

  return (
    <ScreenEntrance variant="setup" motion={prefsV2.motion} style={[styles.screen, { backgroundColor: theme.paper }]}>
      <AppCommandHeader index="04" module="SETUP" title="我的设置" />
      <ScrollView keyboardShouldPersistTaps="handled" contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.content}>
        <PageTitle eyebrow="// 04 SETUP" title="系统与校园配置" detail="偏好和编辑保存在本机，离线时仍可使用。" />
        {!v2Ready ? <StatusLine text={v2Error || '正在读取本机设置…'} theme={theme} /> : null}

        <AccordionItem index={1} title="外观、动效与通知" open={openIndex === 1} onToggle={() => setOpenIndex(openIndex === 1 ? -1 : 1)}>
          <View style={styles.sectionBody}>
            <SectionHeading title="主题" detail="夜间界面采用高对比浅色文字。" />
            <SegmentBar options={[{ value: 'day', label: '日间' }, { value: 'night', label: '夜间' }]} value={prefsV2.theme} onChange={(value) => {
              const theme = value as AppPrefsV2['theme'];
              setThemeMode(theme);
              void updatePrefsV2({ theme });
            }} />
            <SectionHeading title="屏幕与触觉反馈" detail="精简模式降低转场强度，关闭模式停用专属入场动效。" />
            <SegmentBar options={MOTION_LEVELS} value={prefsV2.motion} onChange={(value) => void updatePrefsV2({ motion: value as MotionLevel })} />
            <SettingToggle label="轻触觉反馈" detail="按键触感由系统触觉能力支持。" value={prefsV2.haptic} onValueChange={(haptic) => void updatePrefsV2({ haptic })} theme={theme} />
            <SettingToggle label="机械微音效" detail="控制界面操作的轻量反馈音效。" value={prefsV2.sound} onValueChange={(sound) => void updatePrefsV2({ sound })} theme={theme} />
            <SectionHeading title="系统通知" detail="Android 13 及以上版本需要授权通知权限。" />
            <View style={styles.inlineActions}>
              <ActionButton title={notificationPermission === 'granted' ? '通知权限已开启' : '申请通知权限'} theme={theme} onPress={() => void requestNotificationAccess()} />
              <ActionButton title="打开系统设置" theme={theme} onPress={() => void openSystemSettings()} />
            </View>
            <SettingToggle label="课程提醒开关" value={prefsV2.notifications} onValueChange={(notifications) => {
              if (notifications && notificationPermission !== 'granted') void requestNotificationAccess();
              else void updatePrefsV2({ notifications });
            }} theme={theme} />
            <View style={styles.memoryCard}>
              <Text selectable style={styles.bodyStrong}>本机离线定时提醒 · 未来 24h 待触发 {offlineReminders.length} 条</Text>
              <Text selectable style={styles.mutedText}>覆盖课前撤离（提前 5 分）、在途截止与硬 DDL（60m/15m）预警，断网有效。</Text>
              {offlineReminders.slice(0, 5).map((rem) => (
                <Text selectable key={rem.id} style={styles.bodyText}>
                  {rem.triggerAtIso.slice(11, 16)} · {rem.title}
                </Text>
              ))}
              <ActionButton title="刷新并同步本机提醒" theme={theme} onPress={() => void syncOfflineRemindersNow().then((res) => setNotificationMessage(res.skippedReason ? `提醒计划已计算：${res.skippedReason}` : `已注册 ${res.scheduledCount} 条本机离线提醒。`))} />
            </View>
            {notificationMessage ? <StatusLine text={notificationMessage} theme={theme} /> : null}
          </View>
        </AccordionItem>

        <AccordionItem index={2} title="课表导入与作息节次" open={openIndex === 2} onToggle={() => setOpenIndex(openIndex === 2 ? -1 : 2)}>
          <View style={styles.sectionBody}>
            <SectionHeading title="课表文件" detail="支持 CSV、ICS、TXT、JSON、XLSX，也可粘贴教务文本。文件选择取消或受限时仍能粘贴。" />
            <ActionButton title="选择课表文件" theme={theme} onPress={() => void loadScheduleFile()} />
            <Field label="课表文本" theme={theme}>
              <TextInput multiline value={sourceText} onChangeText={setSourceText} placeholder="粘贴 CSV、ICS、TXT 或课表 JSON" placeholderTextColor={theme.muted} style={styles.textArea} />
            </Field>
            <LabeledInput label="学期首周日期" value={termStart} onChangeText={setTermStart} placeholder="2026-09-07" />
            <View style={styles.inlineActions}>
              <ActionButton title={scheduleBusy ? '处理中…' : 'AI 智能解析'} theme={theme} onPress={() => void parseScheduleWithAI()} />
              <ChamferButton title={scheduleBusy ? '正在预检…' : '本地解析并预检'} disabled={scheduleBusy} onPress={() => void parseScheduleLocally()} />
            </View>
            <SectionHeading title="冬夏作息" detail={'当前：' + activePeriodTemplate + ' · 节次整体偏移 ' + prefsV2.periodShiftMin + ' 分钟。'} />
            <SegmentBar options={[{ value: 'summer', label: '夏令时' }, { value: 'winter', label: '冬令时' }]} value={prefsV2.season} onChange={(value) => void updatePrefsV2({ season: value as AppPrefsV2['season'] })} />
            <SegmentBar options={PERIOD_TEMPLATES.map((template) => ({ value: template.id, label: template.name }))} value={findPeriodTemplate(activeCampusV2.periodSchedule.id)?.id ?? PERIOD_TEMPLATES[0].id} onChange={updatePeriodTemplate} />
            <LabeledInput label={'节次偏移 · ' + prefsV2.periodShiftMin + ' 分钟'} value={periodShiftText} onChangeText={setPeriodShiftText} onBlur={() => {
              const periodShiftMin = Number(periodShiftText);
              if (Number.isInteger(periodShiftMin) && periodShiftMin >= -30 && periodShiftMin <= 30) void updatePrefsV2({ periodShiftMin });
              else setPeriodShiftText(String(prefsV2.periodShiftMin));
            }} keyboardType="numbers-and-punctuation" />
            <LabeledInput label={'最小可用空窗 · ' + prefsV2.minGapThresholdMin + ' 分钟'} value={minGapText} onChangeText={setMinGapText} onBlur={() => {
              const minGapThresholdMin = Number(minGapText);
              if (Number.isInteger(minGapThresholdMin) && minGapThresholdMin >= 15 && minGapThresholdMin <= 90) void updatePrefsV2({ minGapThresholdMin });
              else setMinGapText(String(prefsV2.minGapThresholdMin));
            }} keyboardType="number-pad" />
            {schedulePreview ? <View style={styles.previewBox}>
              <Text selectable style={styles.bodyText}>课程 {schedulePreview.courses.length} 门 · 冲突 {schedulePreview.conflicts.length} 处 · 地点待核对 {schedulePreview.unmapped.length} 项</Text>
              {schedulePreview.unmapped.map((place) => <Text selectable key={place} style={styles.warnText}>未匹配地点 · {place}</Text>)}
              {schedulePreview.conflicts.slice(0, 5).map((conflict, index) => <Text selectable key={index} style={styles.warnText}>时间冲突 · {conflict.map((course) => course.title).join(' / ')}</Text>)}
              <View style={styles.inlineActions}><ActionButton title="保存预检结果" theme={theme} disabled={schedulePreview.courses.length === 0 || schedulePreview.conflicts.length > 0} onPress={() => void confirmSchedule()} /><ActionButton title="清除预览" theme={theme} onPress={() => setSchedulePreview(null)} /></View>
            </View> : null}
            <SectionHeading title={'本机课表 · ' + courseCatalog.length + ' 门'} detail="手动课程支持星期、有效日期、时间段和地点。" />
            {courseCatalog.map((course, index) => <View key={course.id ?? course.title + index} style={styles.rowCard}>
              <View style={styles.flexColumn}><Text selectable style={styles.bodyStrong}>{course.title || '未命名课程'}</Text><Text selectable style={styles.mutedText}>周{course.weekdays.map((day) => WEEKDAYS[day - 1]).join('、')} · {formatClock(course.time)}–{formatClock(course.end_time)} · {course.place}</Text></View>
              <ActionButton title="删除" theme={theme} onPress={() => void removeCourseAt(index).catch((error) => setScheduleMessage(errorText(error, '删除课程失败。')))} />
            </View>)}
            <CollapsibleForm title="手动添加课程" theme={theme}>
              <LabeledInput label="课程名称" value={manualTitle} onChangeText={setManualTitle} placeholder="例如：线性代数" />
              <View style={styles.chipRow}>{WEEKDAYS.map((day, index) => {
                const weekday = index + 1;
                return <ChoicePill key={weekday} title={'周' + day} selected={manualWeekdays.includes(weekday)} onPress={() => setManualWeekdays(manualWeekdays.includes(weekday) ? manualWeekdays.filter((item) => item !== weekday) : [...manualWeekdays, weekday].sort())} />;
              })}</View>
              <View style={styles.inlineFields}>
                <LabeledInput label="开始时间" value={manualStart} onChangeText={setManualStart} placeholder="08:00" />
                <LabeledInput label="结束时间" value={manualEnd} onChangeText={setManualEnd} placeholder="08:45" />
              </View>
              <LabeledInput label="有效起始日" value={manualFrom} onChangeText={setManualFrom} placeholder="2026-09-07" />
              <LabeledInput label="有效截止日" value={manualTo} onChangeText={setManualTo} placeholder="2027-01-15" />
              <LabeledInput label="教室" value={manualRoom} onChangeText={setManualRoom} placeholder="可留空" />
              <View style={styles.chipRow}>{activeCampusV2.nodes.map((node) => <ChoicePill key={node.id} title={node.name} selected={manualPlace === node.name} onPress={() => setManualPlace(node.name)} />)}</View>
              <ActionButton title="保存手动课程" theme={theme} onPress={() => void addCourseManually()} />
            </CollapsibleForm>
            {scheduleMessage ? <StatusLine text={scheduleMessage} theme={theme} /> : null}
          </View>
        </AccordionItem>

        <AccordionItem index={3} title="校园地图与路网配置" open={openIndex === 3} onToggle={() => setOpenIndex(openIndex === 3 ? -1 : 3)}>
          <View style={styles.sectionBody}>
            <SectionHeading title="校园档案" detail="内置校园可切换，地图与边的编辑保存到当前本机档案。" />
            <View style={styles.chipRow}>{campusesV2.map((campus) => <ChoicePill key={campus.id} title={campus.short} selected={activeCampusV2.id === campus.id} onPress={() => void selectCampusV2(campus.id)} />)}</View>
            <LabeledInput label="学校名称" value={schoolName} onChangeText={setSchoolName} onBlur={() => void saveCampusMetadata()} placeholder="吉林大学" />
            <LabeledInput label="校区名称" value={campusName} onChangeText={setCampusName} onBlur={() => void saveCampusMetadata()} placeholder="前卫南区" />
            <LabeledInput label="顶部短码" value={campusShort} onChangeText={setCampusShort} onBlur={() => void saveCampusMetadata()} placeholder="JLU-SOUTH" autoCapitalize="characters" />
            <SectionHeading title="默认起点" />
            <View style={styles.chipRow}>{activeCampusV2.nodes.map((node) => <ChoicePill key={node.id} title={node.name} selected={activeCampusV2.defaultStartNodeId === node.id} onPress={() => {
              campusWithPatch((campus) => ({ ...campus, defaultStartNodeId: node.id, updatedAt: new Date().toISOString() }));
            }} />)}</View>
            <SectionHeading title="默认上课终点" />
            <View style={styles.chipRow}>{activeCampusV2.nodes.map((node) => <ChoicePill key={node.id} title={node.name} selected={activeCampusV2.defaultGoalNodeId === node.id} onPress={() => {
              campusWithPatch((campus) => ({ ...campus, defaultGoalNodeId: node.id, updatedAt: new Date().toISOString() }));
            }} />)}</View>
            <LabeledInput label="AI 建图地点清单" value={commonPlaces} onChangeText={setCommonPlaces} placeholder="宿舍、教学楼、食堂、驿站、图书馆" multiline />
            <ChamferButton title={mapBusy ? '正在生成路网…' : 'AI 生成自建校园路网'} disabled={mapBusy} onPress={() => void buildCampusWithAI()} />
            <View testID="map-editor-slot" style={styles.mapEditorSlot}>
              <CampusMapEditor
                key={activeCampusV2.id}
                campus={activeCampusV2}
                mobility={activeMobilityProfile}
                mapView={prefsV2.mapView}
                onMapViewChange={(mapView) => updatePrefsV2({ mapView })}
                onCampusChange={updateActiveCampusV2}
              />
            </View>
            <View style={styles.inlineActions}>
              <ActionButton title="脱敏导出 JSON" theme={theme} onPress={() => void shareCampusJson()} />
              <ActionButton title="选择 JSON 导入" theme={theme} onPress={() => void pickCampusJson()} />
              <ActionButton title="导入粘贴 JSON" theme={theme} onPress={() => void importCampusJson()} />
            </View>
            <Field label="脱敏校园 JSON" theme={theme}>
              <TextInput multiline value={campusJson} onChangeText={setCampusJson} placeholder="分享 JSON 自动剔除宿舍节点。" placeholderTextColor={theme.muted} style={styles.textArea} />
            </Field>
            {mapMessage ? <StatusLine text={mapMessage} theme={theme} /> : null}
          </View>
        </AccordionItem>

        <AccordionItem index={4} title="通行方式与速度校准" open={openIndex === 4} onToggle={() => setOpenIndex(openIndex === 4 ? -1 : 4)}>
          <View style={styles.sectionBody}>
            <SectionHeading title="默认通行方式" detail="选择后影响后续行程估算。" />
            <View style={styles.chipRow}>{mobilityRecords.map((profile) => <ChoicePill key={profile.id} title={profile.short} selected={activeMobilityProfile.id === profile.id} onPress={() => void selectMobilityProfile(profile.id)} />)}</View>
            {mobilityRecords.map((profile) => <View key={profile.id} style={styles.rowCard}>
              <View style={styles.flexColumn}><Text selectable style={styles.bodyStrong}>{profile.short} · {profile.name}</Text><Text selectable style={styles.mutedText}>{profile.speedKmh.toFixed(1)} km/h · {profile.ratio.toFixed(3)}× · 起步 {profile.overheadMin} 分 · {profile.allowStairs ? '允许台阶' : '避开台阶'}</Text></View>
              <ActionButton title="编辑" theme={theme} onPress={() => beginMobilityEdit(profile)} />
              {!profile.builtin ? <ActionButton title="删除" theme={theme} onPress={() => void deleteMobilityProfileV2(profile.id).catch((error) => setMobilityMessage(errorText(error, '删除方式失败。')))} /> : null}
            </View>)}
            <ActionButton title="＋ 新建自定义通行方式" theme={theme} onPress={() => beginMobilityEdit(null)} />
            {mobilityEditorId ? <CollapsibleForm title={mobilityEditorId === 'new' ? '新建通行方式' : '编辑通行方式'} theme={theme}>
              <LabeledInput label="名称" value={mobilityName} onChangeText={setMobilityName} placeholder="电动滑板" />
              <LabeledInput label="顶部短标" value={mobilityShort} onChangeText={setMobilityShort} placeholder="SKATE" autoCapitalize="characters" />
              <LabeledInput label="速度 · km/h" value={mobilitySpeed} onChangeText={editMobilitySpeed} keyboardType="decimal-pad" />
              <LabeledInput label="相对步行耗时倍率" value={mobilityRatio} onChangeText={editMobilityRatio} keyboardType="decimal-pad" />
              <LabeledInput label="起步、取车或停车额外分钟" value={mobilityOverhead} onChangeText={setMobilityOverhead} keyboardType="number-pad" />
              <SettingToggle label="允许通过台阶捷径" value={mobilityStairs} onValueChange={setMobilityStairs} theme={theme} />
              <View style={styles.inlineActions}><ActionButton title="取消编辑" theme={theme} onPress={() => setMobilityEditorId(null)} /><ActionButton title="保存方式" theme={theme} onPress={() => void saveMobilityEdit()} /></View>
            </CollapsibleForm> : null}
            <SectionHeading title="历史速度校准" detail="计算排除突发插单和离群值的通行样本。超过预测 2.5 倍或低于 0.3 倍的样本不参与。" />
            <Text selectable style={styles.bodyText}>当前方式有效样本 {eligibleSamples.length} 条 · 异常/突发样本已排除</Text>
            <ActionButton title="使用有效样本校准" theme={theme} disabled={eligibleSamples.length < 3} onPress={() => void calibrateMobility()} />
            {mobilityMessage ? <StatusLine text={mobilityMessage} theme={theme} /> : null}
          </View>
        </AccordionItem>

        <AccordionItem index={5} title="休息防卷保护与排程风格" open={openIndex === 5} onToggle={() => setOpenIndex(openIndex === 5 ? -1 : 5)}>
          <View style={styles.sectionBody}>
            <SectionHeading title="排程容量" detail="规划器按可用空窗的填充比例留出余量。" />
            <SegmentBar options={FILL_RATIOS} value={restRules.pressure} onChange={(value) => void updateRestRules({ pressure: value as PressureLevel })} />
            <SectionHeading title="午休免打扰" />
            <View style={styles.inlineFields}>
              <LabeledInput label="开始" value={lunchStart} onChangeText={setLunchStart} onBlur={() => void saveRestTime('lunchStart', lunchStart)} placeholder="12:00" />
              <LabeledInput label="结束" value={lunchEnd} onChangeText={setLunchEnd} onBlur={() => void saveRestTime('lunchEnd', lunchEnd)} placeholder="13:15" />
            </View>
            <SectionHeading title="夜间免打扰" />
            <View style={styles.inlineFields}>
              <LabeledInput label="开始" value={quietStart} onChangeText={setQuietStart} onBlur={() => void saveRestTime('quietStart', quietStart)} placeholder="23:00" />
              <LabeledInput label="结束" value={quietEnd} onChangeText={setQuietEnd} onBlur={() => void saveRestTime('quietEnd', quietEnd)} placeholder="06:30" />
            </View>
            <LabeledInput label="连续专注上限（块）" value={String(restRules.maxConsecutiveBlocks)} onChangeText={(value) => {
              const maxConsecutiveBlocks = Number(value);
              if (Number.isInteger(maxConsecutiveBlocks) && maxConsecutiveBlocks >= 1 && maxConsecutiveBlocks <= 8) void updateRestRules({ maxConsecutiveBlocks });
            }} keyboardType="number-pad" />
            {restMessage ? <StatusLine text={restMessage} theme={theme} /> : null}
          </View>
        </AccordionItem>

        <AccordionItem index={6} title="AI 多级智能体、分层记忆与进化中心" open={openIndex === 6} onToggle={() => setOpenIndex(openIndex === 6 ? -1 : 6)} unread={pendingProposalCount || undefined}>
          <View style={styles.sectionBody}>
            <SectionHeading title="OpenAI-compatible 模型配置" detail="模型 Key 经系统安全存储管理，配置可离线保留。" />
            <Field label="API Key" theme={theme}><TextInput value={providerKey} onChangeText={setProviderKey} secureTextEntry autoCapitalize="none" autoCorrect={false} placeholder={hasProviderKey ? '已保存在本机安全存储' : '粘贴 API Key'} placeholderTextColor={theme.muted} style={styles.input} /></Field>
            <LabeledInput label="Base URL" value={providerBaseUrl} onChangeText={setProviderBaseUrl} autoCapitalize="none" autoCorrect={false} placeholder="https://api.deepseek.com/chat/completions" />
            <LabeledInput label="Model" value={providerModel} onChangeText={setProviderModel} autoCapitalize="none" autoCorrect={false} placeholder={DEFAULT_MODEL} />
            <View style={styles.inlineActions}>
              <ActionButton title={providerBusy ? '处理中…' : '保存配置'} theme={theme} disabled={providerBusy} onPress={() => void saveProviderConfig()} />
              <ActionButton title={providerBusy ? '处理中…' : '测试模型连接'} theme={theme} disabled={providerBusy} onPress={() => void probeProvider()} />
              <ActionButton title="清除 API Key" theme={theme} onPress={() => void clearProviderKey()} />
            </View>
            {providerMessage ? <StatusLine text={providerMessage} theme={theme} /> : null}
            <SectionHeading title="会话与分层记忆" detail="L1 会话最多 6 轮并在退出后清除。L2 SQLite 样本不直接注入 Prompt。" />
            <View style={styles.memoryCard}><Text selectable style={styles.bodyStrong}>L1 · 当前会话 · ≤ 6 轮</Text><Text selectable style={styles.mutedText}>会话结束后自动清除。</Text></View>
            <View style={styles.memoryCard}><Text selectable style={styles.bodyStrong}>L2 · 本机 SQLite · {episodicSampleCount} 条</Text><Text selectable style={styles.mutedText}>行程样本留在本机，用于速度校准，不直接注入模型上下文。</Text></View>
            <View style={styles.memoryCard}>
              <Text selectable style={styles.bodyStrong}>L3 · 原子记忆 · {l3Budget.count}/{l3Budget.maxCount} 条 · {l3Budget.chars}/{l3Budget.maxChars} 字</Text>
              <Text selectable style={styles.mutedText}>同主题以新覆旧，按角色作用域隔离投喂。</Text>
              {l3Memories.map((memory) => (
                <View key={memory.id} style={styles.rowCard}>
                  <Text selectable style={[styles.bodyText, { flex: 1 }]}>{memory.scope} · {memory.text}</Text>
                  <ActionButton title="删除" theme={theme} onPress={() => void removeL3MemoryV2(memory.id)} />
                </View>
              ))}
              {l3Memories.length > 0 ? <ActionButton title="清空全部 L3 记忆" theme={theme} onPress={() => void clearL3MemoriesV2()} /> : null}
              <Text selectable style={styles.auditorRule}>AUDITOR · 记忆注入 0（硬约束免疫）</Text>
            </View>
            <CollapsibleForm title="手动维护 L3 偏好事实" theme={theme}>
              <View style={styles.chipRow}>
                {(['PLANNER', 'SUPERVISOR', 'ESTIMATOR', 'MAPPER'] as const).map((scope) => (
                  <ChoicePill key={scope} title={scope} selected={l3Scope === scope} onPress={() => setL3Scope(scope)} />
                ))}
              </View>
              <LabeledInput label="主题键（同主题覆旧）" value={l3Topic} onChangeText={setL3Topic} placeholder="例如：lunch_rest" />
              <LabeledInput label="原子偏好事实" value={l3Text} onChangeText={setL3Text} placeholder="例如：午休 12:00-13:15 保留不排重脑力" />
              <ActionButton title="写入 L3 记忆" theme={theme} onPress={() => void upsertL3MemoryV2({ scope: l3Scope, topicKey: l3Topic || `pref-${Date.now()}`, text: l3Text }).then(() => { setL3Topic(''); setL3Text(''); setEvolutionMessage('L3 原子事实已保存。'); }).catch((error) => setEvolutionMessage(errorText(error, '保存失败。')))} />
            </CollapsibleForm>
            <SectionHeading title={'进化提案 · 待审 ' + pendingProposalCount} detail="基于 L2 去极值样本按需生成 4 环提案，不静默偷跑 API Key；须人工点击采纳才改写真值。" />
            <ActionButton title={evolutionBusy ? '正在分析 L2 样本…' : '基于 L2 样本生成进化提案'} theme={theme} disabled={evolutionBusy} onPress={() => {
              setEvolutionBusy(true);
              void runEvolutionAnalysis()
                .then((count) => setEvolutionMessage(count > 0 ? `已生成 ${count} 条待审进化提案。` : '当前有效 L2 样本尚不足 3 条或无显著偏差，暂无新提案。'))
                .catch((error) => setEvolutionMessage(errorText(error, '进化分析失败。')))
                .finally(() => setEvolutionBusy(false));
            }} />
            {evolutionMessage ? <StatusLine text={evolutionMessage} theme={theme} /> : null}
            {evolutionProposals.map((proposal) => <View key={proposal.id} style={styles.proposalCard}>
              <Text selectable style={styles.bodyStrong}>{proposal.title}</Text>
              <Text selectable style={styles.mutedText}>{proposal.sourceSummary}</Text>
              <Text selectable style={styles.bodyText}>{proposal.diffPreview}</Text>
              {proposal.status === 'pending' ? <View style={styles.inlineActions}>
                <ActionButton title="采纳" theme={theme} onPress={() => void resolveEvolutionProposal(proposal.id, 'accepted')} />
                <ActionButton title="驳回" theme={theme} onPress={() => void resolveEvolutionProposal(proposal.id, 'rejected')} />
              </View> : <Text selectable style={styles.mutedText}>{proposal.status === 'accepted' ? '已采纳' : '已驳回'}</Text>}
            </View>)}
            <CollapsibleForm title="突发短语" theme={theme}>
              <LabeledInput label="新短语" value={customPhraseText} onChangeText={setCustomPhraseText} placeholder="例如：突发小雨" />
              <ActionButton title="添加短语" theme={theme} onPress={() => void addPhrase()} />
              {customPhrases.map((phrase) => <View key={phrase.id} style={styles.rowCard}><Text selectable style={styles.bodyText}>{phrase.text}</Text><ActionButton title="删除" theme={theme} onPress={() => void removeCustomPhrase(phrase.id)} /></View>)}
            </CollapsibleForm>
          </View>
        </AccordionItem>

        <AccordionItem index={7} title="数据备份与电脑局域网同步" open={openIndex === 7} onToggle={() => setOpenIndex(openIndex === 7 ? -1 : 7)}>
          <View style={styles.sectionBody}>
            <View style={styles.localStatus}><Text selectable style={styles.bodyStrong}>LOCAL-FIRST · {v2Ready ? '本机数据库已就绪' : '正在读取本机数据库'}</Text><Text selectable style={styles.mutedText}>校园、课程、事件和偏好存储在设备本机，可脱离网络使用。</Text></View>
            <SectionHeading title="个人数据快照" detail="完整快照通过系统分享导出，可从 JSON 文件或粘贴内容恢复。" />
            <View style={styles.inlineActions}>
              <ActionButton title="导出个人快照" theme={theme} onPress={() => void exportPersonalBackup()} />
              <ActionButton title="选择快照文件恢复" theme={theme} onPress={() => void pickBackupFile()} />
              <ActionButton title="恢复粘贴快照" theme={theme} onPress={() => void restorePersonalBackup()} />
            </View>
            <Field label="个人快照 JSON" theme={theme}><TextInput multiline value={backupJson} onChangeText={setBackupJson} placeholder="导出后可查看，或粘贴要恢复的快照。" placeholderTextColor={theme.muted} style={styles.textArea} /></Field>
            {backupMessage ? <StatusLine text={backupMessage} theme={theme} /> : null}
            <SectionHeading title="电脑局域网同步" detail="沿用既有配对凭据、同步接口和冲突处理。" />
            <View style={styles.localStatus}><Text selectable style={styles.bodyStrong}>{syncStatusLabel(syncStatus)}</Text>{syncError ? <Text selectable style={styles.warnText}>{syncError}</Text> : null}<Text selectable style={styles.mutedText}>待处理冲突 {conflictCount} 项 · 配对后可同步旧版数据。</Text></View>
            {syncStatus === 'unpaired' ? <Link href="/pair" asChild><Pressable accessibilityRole="button" style={styles.primaryLink}><Text style={styles.primaryLinkText}>配对电脑</Text></Pressable></Link> : <View style={styles.inlineActions}><ActionButton title="立即同步" theme={theme} onPress={() => void syncNow()} /><ActionButton title="解除配对" theme={theme} onPress={() => void unpair()} /></View>}
            {conflictCount > 0 ? <Link href="/conflicts" asChild><Pressable accessibilityRole="button" style={styles.secondaryLink}><Text style={styles.secondaryLinkText}>查看 {conflictCount} 项同步冲突</Text></Pressable></Link> : null}
            {pairMessage ? <StatusLine text={pairMessage} theme={theme} /> : null}
            <ActionButton title="检查本机配对凭据" theme={theme} onPress={() => void loadCredentials().then((credentials) => setPairMessage(credentials ? '已找到本机配对凭据。' : '尚未配对电脑。')).catch((error) => setPairMessage(errorText(error, '读取配对状态失败。')))} />
          </View>
        </AccordionItem>
      </ScrollView>
    </ScreenEntrance>
  );
}

function SettingToggle({ label, detail, value, onValueChange, theme }: { label: string; detail?: string; value: boolean; onValueChange: (value: boolean) => void; theme: ThemeTokens }) {
  return <View style={[stylesFor(theme).toggleRow, { borderBottomColor: theme.line }]}>
    <View style={stylesFor(theme).flexColumn}><Text selectable style={[stylesFor(theme).bodyStrong, { color: theme.ink }]}>{label}</Text>{detail ? <Text selectable style={[stylesFor(theme).mutedText, { color: theme.muted }]}>{detail}</Text> : null}</View>
    <Switch value={value} onValueChange={onValueChange} trackColor={{ false: theme.line, true: theme.signal }} thumbColor={theme.ink} />
  </View>;
}

function ActionButton({ title, onPress, theme, disabled = false }: { title: string; onPress: () => void; theme: ThemeTokens; disabled?: boolean }) {
  const styles = stylesFor(theme);
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} onPress={onPress} disabled={disabled} style={({ pressed }) => [styles.actionButton, disabled && styles.disabledButton, pressed && !disabled && styles.pressedButton]}>
    <Text selectable style={[styles.actionText, { color: theme.ink }]}>{title}</Text>
  </Pressable>;
}

function Field({ label, children, theme }: { label: string; children: ReactNode; theme: ThemeTokens }) {
  const styles = stylesFor(theme);
  return <View style={styles.field}><Text selectable style={[styles.fieldLabel, { color: theme.muted }]}>{label}</Text>{children}</View>;
}

function StatusLine({ text, theme }: { text: string; theme: ThemeTokens }) {
  return <Text selectable style={[stylesFor(theme).statusText, { color: theme.muted }]}>{text}</Text>;
}

function CollapsibleForm({ title, children, theme }: { title: string; children: ReactNode; theme: ThemeTokens }) {
  const [open, setOpen] = useState(false);
  const styles = stylesFor(theme);
  return <View style={[styles.nestedForm, { borderColor: theme.line, backgroundColor: theme.panel }]}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={styles.nestedHeading}>
      <Text style={[styles.bodyStrong, { color: theme.ink }]}>{title}</Text><Text style={[styles.bodyStrong, { color: theme.ink }]}>{open ? '−' : '+'}</Text>
    </Pressable>
    {open ? <View style={styles.nestedContent}>{children}</View> : null}
  </View>;
}

function NodeEditor({ node, theme, onSave, onRemove }: { node: CampusNodeV2; theme: ThemeTokens; onSave: (patch: Partial<CampusNodeV2>) => void; onRemove: () => void }) {
  const styles = stylesFor(theme);
  const [name, setName] = useState(node.name);
  const [code, setCode] = useState(node.code);
  useEffect(() => { setName(node.name); setCode(node.code); }, [node.name, node.code]);
  return <View style={[styles.nodeCard, { borderColor: theme.line }]}>
    <View style={styles.inlineFields}><LabeledInput label="建筑名称" value={name} onChangeText={setName} onBlur={() => onSave({ name })} /><LabeledInput label="节点短码" value={code} onChangeText={setCode} onBlur={() => onSave({ code })} /></View>
    <Text selectable style={styles.mutedText}>{node.kind} · {node.x},{node.y} · {node.w}×{node.d}×{node.h}</Text>
    <ActionButton title="删除节点及相连道路" theme={theme} onPress={onRemove} />
  </View>;
}

function EdgeEditor({ edge, campus, theme, onAttribute }: { edge: CampusEdgeV2; campus: CampusProfileV2; theme: ThemeTokens; onAttribute: (attr: EdgeAttr) => void }) {
  const styles = stylesFor(theme);
  const from = campus.nodes.find((node) => node.id === edge.from)?.name ?? edge.from;
  const to = campus.nodes.find((node) => node.id === edge.to)?.name ?? edge.to;
  return <View style={[styles.edgeCard, { borderColor: theme.line }]}>
    <Text selectable style={styles.bodyText}>{from} → {to} · {edge.walkMin} 分钟</Text>
    <View style={styles.chipRow}>{EDGE_ATTRIBUTES.map((attribute) => <ChoicePill key={attribute.value} title={attribute.label} selected={edge.attr === attribute.value} onPress={() => onAttribute(attribute.value)} />)}</View>
  </View>;
}

function syncStatusLabel(status: string): string {
  return ({
    loading: '正在读取本机数据', unpaired: '尚未配对电脑', offline: '离线 · 数据已保存在本机',
    syncing: '正在同步', synced: '已完成同步', conflict: '需要处理数据冲突',
  } as Record<string, string>)[status] ?? '等待连接';
}

function stylesFor(theme: ThemeTokens) {
  return makeStyles(theme);
}

function makeStyles(theme: ThemeTokens) {
  return StyleSheet.create({
    screen: { flex: 1 },
    content: { paddingHorizontal: 18, paddingTop: 8, paddingBottom: 48, gap: 10, maxWidth: 720, width: '100%', alignSelf: 'center' },
    sectionBody: { gap: 14 },
    inlineActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
    inlineFields: { flexDirection: 'row', gap: 10 },
    chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
    field: { flex: 1, gap: 7 },
    fieldLabel: { fontSize: 13, fontWeight: '700' },
    input: { minHeight: 48, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.paper, color: theme.ink, paddingHorizontal: 12, fontSize: 15 },
    textArea: { minHeight: 120, maxHeight: 300, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.paper, color: theme.ink, padding: 12, fontSize: 14, textAlignVertical: 'top' },
    actionButton: { minHeight: 40, paddingHorizontal: 12, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.panel, alignItems: 'center', justifyContent: 'center' },
    actionText: { fontSize: 13, fontWeight: '700', textAlign: 'center' },
    disabledButton: { opacity: 0.42 },
    pressedButton: { opacity: 0.7 },
    toggleRow: { minHeight: 54, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 8 },
    flexColumn: { flex: 1, gap: 5 },
    bodyText: { color: theme.ink, fontSize: 14, lineHeight: 20 },
    bodyStrong: { color: theme.ink, fontSize: 14, fontWeight: '800', lineHeight: 20 },
    mutedText: { color: theme.muted, fontSize: 12, lineHeight: 18 },
    statusText: { fontSize: 13, lineHeight: 19 },
    warnText: { color: theme.danger, fontSize: 13, lineHeight: 19 },
    previewBox: { borderWidth: 1, borderColor: theme.line, backgroundColor: theme.panel, padding: 12, gap: 8 },
    rowCard: { flexDirection: 'row', alignItems: 'center', gap: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line, paddingTop: 10 },
    nestedForm: { borderWidth: 1 },
    nestedHeading: { minHeight: 46, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    nestedContent: { borderTopWidth: 1, borderTopColor: theme.line, padding: 12, gap: 12 },
    mapEditorSlot: { gap: 12, borderWidth: 1, borderColor: theme.line, backgroundColor: theme.paper, padding: 12 },
    nodeCard: { borderWidth: 1, padding: 10, gap: 9 },
    edgeCard: { borderWidth: 1, padding: 10, gap: 8 },
    memoryCard: { borderLeftWidth: 3, borderLeftColor: theme.ink, backgroundColor: theme.panel, padding: 12, gap: 6 },
    auditorRule: { color: theme.ink, fontSize: 14, fontWeight: '900', letterSpacing: 0.4 },
    proposalCard: { borderWidth: 1, borderColor: theme.line, padding: 12, gap: 8 },
    localStatus: { borderWidth: 1, borderColor: theme.line, backgroundColor: theme.panel, padding: 12, gap: 6 },
    primaryLink: { minHeight: 46, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFA00', paddingHorizontal: 16 },
    primaryLinkText: { color: '#141517', fontSize: 14, fontWeight: '900' },
    secondaryLink: { minHeight: 42, borderWidth: 1, borderColor: theme.line, alignItems: 'center', justifyContent: 'center' },
    secondaryLinkText: { color: theme.ink, fontSize: 13, fontWeight: '700' },
  });
}
