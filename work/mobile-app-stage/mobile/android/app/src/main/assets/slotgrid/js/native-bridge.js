'use strict';
/* ==========================================================================
   《时隙协议 SLOTGRID》V4 前端 ↔ Android 原生 JSBridge 实时适配层
   - 仅在 Android/iOS WebView（存在 window.ReactNativeWebView）时激活；
   - 桌面浏览器预览完全静默退出，保持 100% 独立离线预览兼容性；
   - 全量对接 SQLite 持久化、SecureStore 模型密钥、02A/02B/02C/Negotiator、
     L2 样本采集与 4 环进化中心、L3 记忆治理、24h 离线提醒、XLSX 课表与 USB 直连同步。
   ========================================================================== */
(function initNativeBridge() {
  if (!window.ReactNativeWebView) return;
  const G = window.SLOTGRID;
  if (!G) return;

  document.documentElement.dataset.nativeShell = 'true';

  const pending = new Map();
  let seq = 0;
  let syncTimer = null;
  let nativeWrites = Promise.resolve();
  let lastStateSyncSequence = 0;
  const pendingPeriodSaves = new Map();
  const pendingCampusMerges = new Map();
  const pendingReboundEvents = new Map();
  let bootedOnce = false;
  let hydrating = false;
  let lastLocalCourseSyncAt = 0;
  let lastFocusForLive = undefined;

  const defaultLlmModel = 'deepseek-flash';
  const N = (G.native = {
    ready: false,
    allowLanSync: false,
    appVersion: '2.12.0',
    llm: {
      baseUrl: '',
      model: defaultLlmModel,
      hasApiKey: false,
    },
    l3Memories: [],
    l3Budget: { count: 0, maxCount: 15, chars: 0, maxChars: 350 },
    evolutionProposals: [],
    episodicSampleCount: 0,
    offlineReminders: [],
    liveCapabilities: { notificationsGranted: false, canPostPromoted: false, overlayGranted: false, sdkInt: 0, liveActive: false, overlayActive: false },
    liveSnapshot: null,
    liveStatusLoaded: false,
    liveStatusLoading: false,
    liveStatusCheckedAt: 0,
    livePreferences: { liveReminderEnabled: true, floatingCapsuleEnabled: false },
    sync: { status: 'unpaired', error: null, conflictCount: 0 },
    lastAgentTrace: null,
    l1History: [],
    pendingNegotiation: null,
    lastScheduleMsg: '',
    scheduleFileLoading: '',
    lastCampusAiMsg: '',
    lastLlmMsg: '',
    lastReminderMsg: '',
    lastEvolutionMsg: '',
    lastSyncMsg: '',
    excludedMissing: Object.create(null),
    includedRoomMissing: Object.create(null),
    busy: {},
    incidentActive: false,
  });
  const isMissingSelected = (name, isRoom = G.isLikelyRoomName?.(name)) =>
    isRoom ? Boolean(N.includedRoomMissing[name]) : !N.excludedMissing[name];
  const clearMissingSelection = (name) => {
    delete N.excludedMissing[name];
    delete N.includedRoomMissing[name];
  };

  function applySafeArea(area) {
    if (!area || typeof area !== 'object') return;
    const top = Number.isFinite(Number(area.top)) ? Math.max(0, Math.round(Number(area.top))) : 0;
    const bottom = Number.isFinite(Number(area.bottom)) ? Math.max(0, Math.round(Number(area.bottom))) : 0;
    document.documentElement.style.setProperty('--sg-safe-top', top + 'px');
    document.documentElement.style.setProperty('--sg-safe-bottom', bottom + 'px');
  }

  function callNative(method, params = {}, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      const id = 'sg-' + (++seq) + '-' + Date.now().toString(36);
      const timer = timeoutMs > 0 ? setTimeout(() => {
        pending.delete(id);
        reject(new Error('原生桥接调用超时：' + method));
      }, timeoutMs) : null;
      pending.set(id, { resolve, reject, timer });
      try {
        window.ReactNativeWebView.postMessage(JSON.stringify({ kind: 'rpc', id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  G.parsePeriodScheduleText = (text, mode) => callNative(
    'parsePeriodScheduleText',
    { text, mode },
    mode === 'ai' ? 60000 : 45000,
  );

  const canExitTripRoute = () => G.state.page === 'trip' && (G.currentRoutePreview?.()
    || (G.state.mapOpen && G.state.mapRouteView === 'day'));

  function notifyBackState() {
    try {
      const overlay = document.querySelector('#overlay');
      const hasSheet = Boolean(overlay && overlay.children.length > 0);
      const canHandleBack = hasSheet
        || Boolean(G.state.wireMode)
        || (G.state.page === 'trip' && G.state.phase === 'focus')
        || (G.state.page === 'slots' && Boolean(G.state.build))
        || Boolean(canExitTripRoute())
        || G.state.page !== 'trip';
      window.ReactNativeWebView.postMessage(JSON.stringify({ kind: 'ui-nav', canHandleBack }));
    } catch {
      // Ignore bridge post failures while detaching.
    }
  }

  function handleNativeBack() {
    const overlay = document.querySelector('#overlay');
    if (overlay && overlay.children.length > 0) {
      G.close();
      notifyBackState();
      return;
    }
    if (G.state.wireMode) {
      G.state.wireMode = false;
      G.state.wireFrom = null;
      G.render();
      return;
    }
    if (G.state.page === 'slots' && G.state.build) {
      G.state.build = false;
      G.render();
      return;
    }
    if (canExitTripRoute()) {
      G.actions['exit-route-preview']();
      return;
    }
    if (G.state.page === 'trip' && G.state.phase === 'focus') {
      G.actions['focus-dismiss']();
      return;
    }
    if (G.state.page !== 'trip') {
      G.goto('trip');
    }
  }

  function handleLiveScheduleAction(payload) {
    if (!payload || typeof payload !== 'object') return;
    const action = String(payload.action || '');
    if (action.indexOf('focus-') === 0 && payload.eventId
      && payload.eventId !== G.state.focus?.eventId) return;
    const targetPage = payload.targetPage === 'trip' || payload.targetPage === 'slots'
      ? payload.targetPage
      : (action.indexOf('focus-') === 0 || action === 'open-trip' ? 'trip' : 'slots');
    if (targetPage && G.state.page !== targetPage) G.goto(targetPage);

    if (action === 'focus-toggle-pause') {
      if (G.state.focus && G.actions['focus-pause']) G.actions['focus-pause']();
      return;
    }
    if (action === 'focus-open-complete') {
      if (G.state.focus && G.actions['focus-complete']) G.actions['focus-complete']();
      return;
    }
    if (action === 'open-trip' || action === 'open-slots' || action === 'open') {
      G.goto(targetPage);
      return;
    }
  }

  window.__SLOTGRID_ON_NATIVE__ = function onNativeMessage(raw) {
    let msg;
    try {
      msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'rpc-result' && typeof msg.id === 'string') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.data);
      else entry.reject(new Error(msg.error || '原生操作失败'));
      return;
    }
    if (msg.kind === 'event') {
      if (msg.name === 'safe-area') {
        applySafeArea(msg.payload);
      } else if (msg.name === 'native-back') {
        handleNativeBack();
      } else if (msg.name === 'live-schedule-action') {
        handleLiveScheduleAction(msg.payload);
      } else if (msg.name === 'agent-stage' && msg.payload) {
        window.dispatchEvent(new CustomEvent('slotgrid:agent-stage', { detail: msg.payload }));
      } else if (msg.name === 'state-sync' && msg.payload) {
        const { sequence } = msg.payload;
        if (Number.isSafeInteger(sequence)) {
          if (sequence <= lastStateSyncSequence) return;
          lastStateSyncSequence = sequence;
        }
        const suppressNativeEcho = !msg.payload.restored;
        const prevHydrating = hydrating;
        if (suppressNativeEcho) hydrating = true;
        let migrated = false;
        let returnChanged = false;
        try {
        let needsReconcile = false;
        const previousCampusId = G.state.campus?.id;
        if (msg.payload.restored) {
          clearTimeout(syncTimer);
          resetScheduleImport();
          clearDateBlockGuards(previousCampusId,null);
          lastLocalCourseSyncAt = 0;
          for (const profile of G.allCampuses()) {
            profile.manualCourses = [];
            profile.overrides = {};
          }
          G.state.overrides = {};
          G.state.routeWindow = null;
          G.clearReturnHome?.();
          Object.assign(G.state, { returnHome: null, manualPositionAt: null, wireMode: false });
          delete G.state.manualPositionDate;
          N.handlingSample = null;
          N.incidentActive = false;
          G.state.position = '';
          G.state.phase = 'idle';
        }
        if (msg.payload.sync) N.sync = msg.payload.sync;
        if (Array.isArray(msg.payload.campuses) && msg.payload.campuses.length > 0) {
          const activeField = document.activeElement?.dataset?.campusField;
          const sameActive = msg.payload.activeCampusId === G.state.campus?.id;
          if (!(sameActive && (activeField || pendingCampusMerges.has(previousCampusId)))) {
            applyCampusesFromNative(msg.payload.campuses, msg.payload.activeCampusId);
            needsReconcile = true;
          }
        }
        if (previousCampusId !== G.state.campus?.id) clearDateBlockGuards(previousCampusId,null);
        if (Array.isArray(msg.payload.mobilityProfiles) && msg.payload.mobilityProfiles.length > 0) {
          applyModesFromNative(msg.payload.mobilityProfiles, msg.payload.activeMobilityId);
        }
        if (
          Array.isArray(msg.payload.courseCatalog)
          && msg.payload.activeCampusId === G.state.campus?.id
          && (msg.payload.restored || msg.payload.activeCampusId !== previousCampusId
            || (!pendingPeriodSaves.has(msg.payload.activeCampusId) && Date.now() - lastLocalCourseSyncAt > 1500))
        ) {
          if (applyCatalogCoursesFromNative(msg.payload.courseCatalog)) {
            needsReconcile = true;
          }
        }
        if (applyDayOverrides(msg.payload.dayOverrides, msg.payload.activeCampusId)) needsReconcile = true;
        if (msg.payload.restored && msg.payload.restRules) {
          const rest = msg.payload.restRules;
          G.state.lunch = G.normalizeLunchTimes([rest.lunchStart, rest.lunchEnd]).times;
          G.state.quiet = [rest.quietStart, rest.quietEnd];
          G.state.pressure = rest.pressure;
          G.state.focusMax = rest.maxConsecutiveBlocks;
        }
        if (msg.payload.restored && msg.payload.prefs) {
          const prefs = msg.payload.prefs;
          G.state.theme = prefs.theme;
          G.state.motion = prefs.motion;
          G.state.haptic = prefs.haptic;
          G.state.sound = prefs.sound;
          G.state.season = prefs.season;
          G.state.mapView = prefs.mapView === '2d' ? 'graph' : 'iso';
          G.state.periodShift = prefs.periodShiftMin;
          G.state.threshold = prefs.minGapThresholdMin;
        }
        if (Array.isArray(msg.payload.events) && (msg.payload.eventsInitialized || msg.payload.events.length > 0)) {
          G.state.events = msg.payload.events.map(item => {
            const event = convertNativeEventToV4(item), binding = pendingReboundEvents.get(event.id);
            if (binding) Object.assign(event, binding);
            return event;
          });
          needsReconcile = true;
        }
        if (Array.isArray(msg.payload.scheduledBlocks)) {
          G.state.placed = mergeSyncedBlocksWithPending(msg.payload.scheduledBlocks);
          needsReconcile = true;
        }
        if ('lastUndoEntry' in msg.payload) {
          G.state.lastAutoUndo = msg.payload.lastUndoEntry || null;
        }
        if (Array.isArray(msg.payload.todayHabits)) G.state.todayHabits = msg.payload.todayHabits;
        if (Array.isArray(msg.payload.habitRules)) G.state.habitRules = msg.payload.habitRules;
        if (Array.isArray(msg.payload.offlineReminders)) N.offlineReminders = msg.payload.offlineReminders;
        // Event-only patches omit prefs. A preferences snapshot is authoritative.
        if ('prefs' in msg.payload || msg.payload.restored) {
          N.allowLanSync = msg.payload.prefs?.allowLanSync === true;
        }
        if (msg.payload.prefs) {
          G.state.notifications = Boolean(msg.payload.prefs.notifications);
          const autoClassView = msg.payload.prefs.autoClassView !== false;
          if (pendingAutoClassView === undefined || pendingAutoClassView === autoClassView || msg.payload.restored) {
            G.state.autoClassView = autoClassView;
            pendingAutoClassView = undefined;
          }
          G.state.liveReminderEnabled = msg.payload.prefs.liveReminderEnabled !== false;
          G.state.floatingCapsuleEnabled = Boolean(msg.payload.prefs.floatingCapsuleEnabled);
          N.livePreferences = {
            liveReminderEnabled: G.state.liveReminderEnabled,
            floatingCapsuleEnabled: G.state.floatingCapsuleEnabled,
          };
        }
        if (msg.payload.liveScheduleSnapshot) N.liveSnapshot = msg.payload.liveScheduleSnapshot;
        if (Array.isArray(msg.payload.l3Memories)) N.l3Memories = msg.payload.l3Memories;
        if (msg.payload.l3Budget) N.l3Budget = msg.payload.l3Budget;
        if (Array.isArray(msg.payload.evolutionProposals)) N.evolutionProposals = msg.payload.evolutionProposals;
        if (msg.payload.sampleSummary) {
          G.sampleSummary = msg.payload.sampleSummary;
          N.episodicSampleCount = Number(msg.payload.sampleSummary.campusTotal ?? msg.payload.sampleSummary.totalCount ?? 0);
        } else if (typeof msg.payload.episodicSampleCount === 'number') {
          N.episodicSampleCount = msg.payload.episodicSampleCount;
        }
        updateRedDot();
        migrated = Boolean(G.migrateManualPosition?.());
        returnChanged = Boolean(G.reconcileReturnHome?.());
        if (needsReconcile || returnChanged) {
          G.reconcile?.();
          G.syncCampusDisplay?.();
        }
        G.render();
        } finally {
          hydrating = prevHydrating;
        }
        if (msg.payload.restored) G.persist?.();
        else if (migrated || returnChanged) origPersist?.();
      }
    }
  };

  window.SLOTGRID_NATIVE = { call: callNative, notifyBackState };
  G.restoreBackupNative = (json) => runScheduleWrite('importBackupJson', { json }, null);

  const dateBlockSyncGuards = new Map();
  const dateBlockSessionId = Date.now().toString(36) + Math.random().toString(36).slice(2);
  let dateBlockVersion = 0;
  let dateBlockGeneration = 0;
  let scheduleWrites = 0;
  const dateBlockKey = (campusId,date) => JSON.stringify([campusId,date]);
  const datesForEvent = id => [...new Set([
    ...(G.state.placed||[]).filter(block=>block.eventId===id).map(block=>block.date),
    ...[...dateBlockSyncGuards.values()].filter(guard=>guard.blocks.some(block=>block.eventId===id)).map(guard=>guard.date),
  ])];
  G.canEditDateBlocks = () => scheduleWrites === 0 && !hydrating && N.ready;

  function clearDateBlockGuards(campusId, dates) {
    if (!dates) {
      dateBlockGeneration += 1;
      dateBlockSyncGuards.clear();
      return;
    }
    for (const date of dates) dateBlockSyncGuards.delete(dateBlockKey(campusId,date));
  }

  function dateBlockSignature(blocks) {
    return JSON.stringify(blocks.map(block=>[
      block.id,block.eventId,block.gapId,block.start,block.duration,block.partIndex||1,block.partTotal||1,
      block.status||'placed',block.source||'manual',block.campusId,
    ]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
  }

  async function rereadDateBlocks(campusId,date,current) {
    if (!current()) return;
    const result = await callNative('readDateBlocks', { date, expectedCampusId: campusId });
    if (!current() || result.campusId !== campusId) return;
    clearDateBlockGuards(campusId,date?[date]:null);
    const blocks=filterBlocksForActiveCampus(result.blocks);
    G.state.placed=date?[...G.state.placed.filter(block=>block.date!==date),...blocks]:blocks;
    G.refreshAfterChange();
  }

  function runScheduleWrite(method,params,dates,apply) {
    const campusId = G.state.campus?.id;
    const requestedGeneration = dateBlockGeneration;
    scheduleWrites += 1;
    return queueNativeWrite(async () => {
      if (!dates) clearTimeout(syncTimer);
      if (G.state.campus?.id !== campusId || dateBlockGeneration !== requestedGeneration) throw new Error('日程上下文已更新，请重试。');
      clearDateBlockGuards(campusId,dates);
      const generation = dateBlockGeneration;
      try {
        const result = await callNative(method,params);
        if (G.state.campus?.id === campusId && dateBlockGeneration === generation) apply?.(result,campusId);
        return result;
      } catch (error) {
        const current = () => G.state.campus?.id === campusId && dateBlockGeneration === generation;
        for (const date of dates?.length ? dates : ['']) await rereadDateBlocks(campusId,date,current).catch(()=>undefined);
        throw error;
      }
    }).finally(()=>{ scheduleWrites -= 1; });
  }

  function applyScheduleBlocks(nativeBlocks, dates, campusId) {
    if (!Array.isArray(nativeBlocks)) return;
    const incoming = filterBlocksForActiveCampus(nativeBlocks);
    const affected = dates?.length ? dates : [...new Set([...G.state.placed,...incoming].map(block=>block.date))];
    for (const date of affected) {
      const blocks = incoming.filter(block=>block.date===date);
      dateBlockSyncGuards.set(dateBlockKey(campusId,date),{campusId,date,blocks,pending:false});
    }
    G.state.placed = mergeSyncedBlocksWithPending(nativeBlocks,true);
  }

  function filterBlocksForActiveCampus(blocks) {
    const activeCampusId = G.state.campus?.id;
    const eventCampuses = new Map((G.state.events || []).map(event => [event.id, event.campusId]));
    const visible = [];
    for (const block of blocks || []) {
      if (!block || block.status === 'bumped') continue;
      const campusId = block.campusId || eventCampuses.get(block.eventId) || activeCampusId;
      if (!activeCampusId || campusId === activeCampusId) {
        visible.push(convertNativeBlockToV4({ ...block, campusId }));
      }
    }
    return visible;
  }

  function mergeSyncedBlocksWithPending(nativeBlocks,fromMutation=false) {
    let incoming = filterBlocksForActiveCampus(nativeBlocks);
    const campusId = G.state.campus?.id;
    for (const [key,guard] of dateBlockSyncGuards) {
      if (guard.campusId !== campusId) continue;
      const actual = incoming.filter(block=>block.date===guard.date);
      if (!guard.pending && dateBlockSignature(actual)===dateBlockSignature(guard.blocks)) {
        if (!fromMutation) dateBlockSyncGuards.delete(key);
      } else {
        incoming = [...incoming.filter(block=>block.date!==guard.date),...guard.blocks];
      }
    }
    return incoming;
  }

  function applyCatalogCoursesFromNative(courses) {
    if (!Array.isArray(courses)) return false;
    const mapped = convertCatalogCoursesToV4(courses, G.state.campus);
    if (mapped !== null) {
      G.state.campus.manualCourses = mapped;
      return true;
    }
    return false;
  }

  function updateRedDot() {
    const pendingCount = N.evolutionProposals.filter((p) => p.status === 'pending').length;
    G.state.redDot = pendingCount > 0;
  }

  function convertNativeCampusToV4(campus, existing) {
    const cloneJsonValue = (val) => (val && typeof val === 'object' ? JSON.parse(JSON.stringify(val)) : undefined);
    const nodes = (campus.nodes || []).map((n) => ({
      id: n.id,
      name: n.name,
      code: n.code,
      kind: n.kind,
      x: n.x,
      y: n.y,
      w: n.w,
      d: n.d,
      h: n.h,
      open: n.open || '全天可达',
      peakQueue: n.peakQueue || '暂无记录',
      queueBuckets: n.queueBuckets ? { ...n.queueBuckets } : undefined,
      ...(n.modelSpec && typeof n.modelSpec === 'object' ? { modelSpec: cloneJsonValue(n.modelSpec) } : {}),
      ...(n.visualStyle && typeof n.visualStyle === 'object' ? { visualStyle: cloneJsonValue(n.visualStyle) } : {}),
      aliases: Array.isArray(n.aliases) ? [...n.aliases] : [],
    }));
    const edges = (campus.edges || []).map((e) => ({
      id: e.id,
      from: e.from,
      to: e.to,
      walkMin: e.walkMin,
      bikeMin: Number.isFinite(Number(e.bikeMin)) ? Number(e.bikeMin) : Math.max(.1, +(e.walkMin * 4.8 / (G.state.modes?.find(mode => mode.id === 'bike')?.speedKmh || 13.5)).toFixed(1)),
      ...(typeof e.manualWalk === 'boolean' ? { manualWalk: e.manualWalk } : {}),
      attr: e.attr === 'stairs' ? 'stairs' : 'normal',
      label: e.label || '校园道路',
    }));
    const closed = (campus.edges || []).filter((e) => e.attr === 'blocked').map((e) => e.id);
    const rawPeriods = Array.isArray(campus.periodSchedule?.periods) ? campus.periodSchedule.periods : [];
    const nativePeriods = rawPeriods.map(period => ({ ...period }));
    const afternoonPeriod = nativePeriods.find((period) => G.minutes(period.startTime) >= 720 && G.minutes(period.startTime) < 1080);
    const eveningPeriod = nativePeriods.find((period) => G.minutes(period.startTime) >= 1080);
    const importedSchedule = nativePeriods.length ? {
      ...(existing?.schedule || {}),
      template: existing?.schedule?.template || '45',
      count: nativePeriods.length,
      start: nativePeriods[0].startTime || '08:00',
      duration: Math.max(1, G.minutes(nativePeriods[0].endTime) - G.minutes(nativePeriods[0].startTime)),
      afternoonStart: afternoonPeriod?.startTime || existing?.schedule?.afternoonStart || '13:30',
      eveningStart: eveningPeriod?.startTime || existing?.schedule?.eveningStart || '18:30',
      firstMonday: existing?.schedule?.firstMonday || '2026-08-31',
      customEdited: Boolean(existing?.schedule?.customEdited),
      detectedFromSource: Boolean(existing?.schedule?.detectedFromSource || String(campus.periodSchedule?.id || '').startsWith('imported_')),
    } : existing?.schedule;
    const nextCampus = {
      ...(existing || {}),
      id: campus.id,
      school: campus.school,
      name: campus.name,
      short: campus.short,
      origin: nodes.some(node => node.id === campus.defaultStartNodeId) ? campus.defaultStartNodeId : '',
      ...(nodes.some(node => node.id === campus.defaultGoalNodeId) ? { defaultGoalNodeId: campus.defaultGoalNodeId } : {}),
      nodes,
      edges,
      ...(campus.periodSchedule ? { periodSchedule: { ...campus.periodSchedule, periods: nativePeriods } } : {}),
      ...(importedSchedule?.detectedFromSource ? { periodConfig: {
        periodCount: nativePeriods.length,
        afternoonStart: nativePeriods.find(period => G.minutes(period.startTime) >= 720 && G.minutes(period.startTime) < 1080)?.startTime || '',
        eveningStart: nativePeriods.find(period => G.minutes(period.startTime) >= 1080)?.startTime || '',
        detectedFromSource: true,
      } } : {}),
      ...(importedSchedule ? { schedule: importedSchedule } : {}),
    };
    if (campus.visualStyle && typeof campus.visualStyle === 'object' && !Array.isArray(campus.visualStyle)) {
      nextCampus.visualStyle = cloneJsonValue(campus.visualStyle);
    } else {
      delete nextCampus.visualStyle;
    }
    if (Array.isArray(campus.buildingPresets)) {
      nextCampus.buildingPresets = cloneJsonValue(campus.buildingPresets);
    } else {
      delete nextCampus.buildingPresets;
    }
    return {
      campus: nextCampus,
      closed,
    };
  }

  function convertCatalogCoursesToV4(courses, campus) {
    if (!Array.isArray(courses)) return null;
    if (courses.length === 0) return [];
    const out = [];
    courses.forEach((course, idx) => {
      const days = Array.isArray(course.weekdays) && course.weekdays.length ? course.weekdays : [1];
      const placeStr = String(course.place || '').trim();
      const isOnline = course.delivery === 'online' || /线上|网课|在线|腾讯会议|雨课堂|直播/.test(placeStr);
      const matchedNode = isOnline
        ? null
        : (G.matchCampusNode
          ? G.matchCampusNode(placeStr, campus)
          : campus.nodes.find((n) =>
            n.name === placeStr
            || n.id === placeStr
            || (Array.isArray(n.aliases) && n.aliases.includes(placeStr)),
          ));
      const start = G.time(course.time);
      const end = G.time(course.end_time);
      const rawRoomStr = String(course.room || '').trim();
      const displayPlace = matchedNode ? matchedNode.name : placeStr;
      const roomHasPlacePrefix = displayPlace && rawRoomStr.toLowerCase().startsWith(displayPlace.toLowerCase());
      const roomSuffix = roomHasPlacePrefix ? rawRoomStr.slice(displayPlace.length).trim() : rawRoomStr;
      const roomStr = displayPlace && displayPlace.endsWith('\u697c')
        ? roomSuffix.replace(/^(?:\u6559\u5b66)?\u697c(?:[\s\-\u2014\u2013\u00b7/:\uFF1A]+|(?=\d))/, '').trim()
        : roomSuffix;
      const normalizedRoom = roomHasPlacePrefix && roomStr ? displayPlace + ' ' + roomStr : roomStr;
      const combinedRoom = normalizedRoom
        ? (displayPlace && normalizedRoom.toLowerCase().startsWith(displayPlace.toLowerCase()) ? normalizedRoom : [displayPlace, normalizedRoom].filter(Boolean).join(' '))
        : displayPlace;
      const room = isOnline ? '线上课程' : combinedRoom;
      const first = Number.isInteger(course.start_period) && course.start_period >= 1 ? course.start_period : undefined;
      const last = Number.isInteger(course.end_period) && course.end_period >= (first || 1) ? course.end_period : first;
      const teacher = typeof course.teacher === 'string' ? course.teacher.trim() : '';
      const weeksText = typeof course.weeks_text === 'string' ? course.weeks_text.trim() : '';
      const baseId = course.id || 'cat-' + idx;
      const unsuffixedId = baseId.replace(/(?:-d\d+)+$/, '');
      for (const day of days) {
        const id = days.length === 1 && /-d\d+$/.test(baseId) ? baseId : unsuffixedId + '-d' + day;
        out.push({
          id,
          nativeCourseKey: [String(course.title || '').trim(), day, course.time].join('|'),
          day,
          name: course.title || '未命名课程',
          place: isOnline ? '' : displayPlace,
          room: room || '校园教室',
          nodeId: matchedNode ? matchedNode.id : '',
          ...(first ? { first, last } : {}),
          ...(teacher ? { teacher } : {}),
          ...(weeksText ? { weeksText } : {}),
          start,
          end,
          validFrom: typeof course.valid_from === 'string' ? course.valid_from : '',
          validTo: typeof course.valid_to === 'string' ? course.valid_to : '',
          delivery: isOnline ? 'online' : 'offline',
        });
      }
    });
    return out;
  }

  function convertV4CoursesToCatalog(courses, campus) {
    if (!Array.isArray(courses)) return [];
    const periods = G.periods ? G.periods() : [];
    const firstMonday = G.scheduleSettings?.().firstMonday || '2026-08-31';
    const defaultFrom = G.dateForWeekDay ? G.dateForWeekDay(1, 1) : firstMonday;
    const defaultTo = G.dateForWeekDay ? G.dateForWeekDay(20, 7) : firstMonday;
    const out = [];
    for (const c of courses) {
      if (!c || !c.name) continue;
      let startMin;
      let endMin;
      if (c.first) {
        const p1 = periods[c.first - 1];
        const p2 = periods[(c.last || c.first) - 1];
        if (p1 && p2) {
          startMin = p1.startMin;
          endMin = p2.endMin;
        }
      }
      if ((!Number.isFinite(startMin) || !Number.isFinite(endMin)) && typeof c.start === 'string' && typeof c.end === 'string' && c.start.includes(':') && c.end.includes(':')) {
        startMin = G.minutes(c.start);
        endMin = G.minutes(c.end);
      }
      if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) continue;
      const node = (campus?.nodes || []).find((n) => n.id === c.nodeId);
      const rawPlace = String(c.place || '').trim();
      const rawRoom = String(c.room || '').trim();
      const online = c.delivery === 'online' || /线上|网课|在线/.test(rawRoom || rawPlace);
      const place = online ? '线上课堂' : (node?.name || rawPlace || rawRoom || '校园教室');
      let room = '';
      if (!online && rawRoom) {
        if (rawRoom === place) {
          room = '';
        } else if (rawRoom.startsWith(place)) {
          room = rawRoom.slice(place.length).trim();
        } else if (rawPlace && rawRoom.startsWith(rawPlace)) {
          room = rawRoom.slice(rawPlace.length).trim();
        } else if (node || rawPlace) {
          room = rawRoom;
        }
      }
      const teacher = typeof c.teacher === 'string' ? c.teacher.trim() : '';
      const weeksText = typeof c.weeksText === 'string' ? c.weeksText.trim() : '';
      const startPeriod = Number.isInteger(c.first) && c.first >= 1 ? c.first : undefined;
      const endPeriod = Number.isInteger(c.last) && c.last >= (startPeriod || 1) ? c.last : startPeriod;
      const day = Math.max(1, Math.min(7, Math.trunc(Number(c.day) || 1)));
      out.push({
        id: String(c.id || ''),
        title: String(c.name).trim(),
        weekdays: [day],
        valid_from: /^\d{4}-\d{2}-\d{2}$/.test(c.validFrom || '') ? c.validFrom : defaultFrom,
        valid_to: /^\d{4}-\d{2}-\d{2}$/.test(c.validTo || '') ? c.validTo : defaultTo,
        time: startMin,
        end_time: endMin,
        place,
        ...(room ? { room } : {}),
        ...(teacher ? { teacher } : {}),
        ...(weeksText ? { weeks_text: weeksText } : {}),
        ...(startPeriod ? { start_period: startPeriod, end_period: endPeriod } : {}),
        delivery: online ? 'online' : 'offline',
        source: 'manual',
      });
    }
    return out;
  }

  function captureCourseCatalog() {
    return {
      targetCampusId: G.state.campus.id,
      courses: convertV4CoursesToCatalog(G.courseRows ? G.courseRows() : [], G.state.campus),
      termStart: getEffectiveFirstMonday(),
    };
  }

  G.syncCoursesToNative = ({ savePeriods = false, queuedCatalog } = {}) => {
    // A merge owns the write queue until all its related records have been saved.
    if (queuedCatalog) {
      lastLocalCourseSyncAt = Date.now();
      return callNative('saveCourseCatalog', queuedCatalog).finally(() => { lastLocalCourseSyncAt = Date.now(); });
    }
    if (!N.ready || hydrating) return;
    lastLocalCourseSyncAt = Date.now();
    const { id: campusId, periodSchedule } = G.state.campus;
    const params = captureCourseCatalog();
    let snapshot;
    if (savePeriods) {
      clearTimeout(syncTimer);
      pendingPeriodSaves.set(campusId, periodSchedule);
      snapshot = captureNativeSnapshot(true);
    }
    const write = queueNativeWrite(async () => {
      if (snapshot) await callNative('syncUiSnapshot', snapshot);
      await callNative('saveCourseCatalog', params);
    }).finally(() => {
      lastLocalCourseSyncAt = Date.now();
      if (savePeriods && pendingPeriodSaves.get(campusId) === periodSchedule) pendingPeriodSaves.delete(campusId);
    });
    return savePeriods ? write : write.catch(() => undefined);
  };


  function applyDayOverrides(overrides, campusId) {
    if (!Array.isArray(overrides) || campusId !== G.state.campus?.id) return false;
    const next = Object.fromEntries(Object.entries(G.state.overrides || {}).filter(([, value]) => !value.native));
    const applicable = overrides
      .filter((override) => !override.campusId || override.campusId === campusId)
      .sort((a, b) => Number(Boolean(a.campusId)) - Number(Boolean(b.campusId))
        || String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
    for (const course of G.courseRows()) {
      const key = course.nativeCourseKey || [course.name.trim(), course.day, G.minutes(course.start)].join('|');
      for (const override of applicable) {
        if (override.courseKey !== key) continue;
        const dateKey = override.date + '|' + course.id;
        const room = override.newRoom || override.newPlace || '';
        const place = override.newPlace || room;
        const node = G.matchCampusNode?.(place, G.state.campus) || G.matchCampusNode?.(room, G.state.campus);
        next[dateKey] = override.kind === 'cancel' ? { cancelled: true, native: true }
          : override.kind === 'online' ? { room: '线上课程', delivery: 'online', nodeId: '', native: true }
          : { room: node ? (G.roomWithinBuilding?.(room, node.name) ?? room) : room, place: node?.name || place,
            nodeId: node?.id || '', delivery: 'offline', native: true };
      }
    }
    G.state.overrides = next;
    return true;
  }

  G.onDayOverrideChanged = (params) => queueNativeWrite(() => callNative(
    params.kind ? 'upsertDayOverride' : 'clearDayOverride', params,
  ));

  function getEffectiveFirstMonday() {
    const input = document.querySelector('#schedule-settings [name="firstMonday"]');
    const val = input && typeof input.value === 'string' ? input.value.trim() : '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(val)) return val;
    return G.scheduleSettings?.().firstMonday || '2026-08-31';
  }

  function getEffectivePeriods() {
    return G.periods?.().map((p) => [p.startMin, p.endMin]);
  }

  function applyImportedCourses(courses) {
    lastLocalCourseSyncAt = Date.now();
    const mapped = convertCatalogCoursesToV4(courses, G.state.campus);
    if (mapped) G.state.campus.manualCourses = mapped;
    G.reconcile?.();
    const activeWeeks = G.weeksWithCourses ? G.weeksWithCourses() : [];
    if (activeWeeks.length > 0) {
      const curWeek = G.selectedWeek ? G.selectedWeek() : 1;
      if (G.weekCourseCount && G.weekCourseCount(curWeek) === 0) {
        G.state.viewWeek = activeWeeks[0].week;
        if (G.firstDayWithCourse) G.state.weekDay = G.firstDayWithCourse(activeWeeks[0].week);
      } else if (G.courses && G.courses(G.state.weekDay || G.todayWeekday(), curWeek).length === 0 && G.firstDayWithCourse) {
        G.state.weekDay = G.firstDayWithCourse(curWeek);
      }
      const firstW = activeWeeks[0].week;
      const lastW = activeWeeks[activeWeeks.length - 1].week;
      return firstW === lastW ? '第 ' + firstW + ' 周' : '第 ' + firstW + '–' + lastW + ' 周';
    }
    return '';
  }

  function convertNativeEventToV4(ev) {
    const type = ['cycle', 'ddl', 'fixed', 'habit', 'errand'].includes(ev.category) ? ev.category : 'cycle';
    const credMap = { pickup: '取件码', food: '取餐码', booking: '预约号', plain: '普通任务' };
    return {
      id: ev.id,
      title: ev.title,
      type,
      typeLabel: G.types?.[type] || type,
      duration: ev.durationMin || 30,
      units: Math.max(1, Math.ceil((ev.durationMin || 30) / 20)),
      priority: ev.priority || 'MID',
      ddl: ev.deadlineText || '',
      deadlineIso: ev.deadlineIso || null,
      fixedStartMin: ev.fixedStartMin ?? null,
      fixedEndMin: ev.fixedEndMin ?? null,
      nodeId: ev.nodeId || null,
      campusId: ev.campusId ?? null,
      placeName: ev.placeName || '',
      pickupCode: ev.credential?.code || null,
      credential: credMap[ev.credential?.kind] || '普通任务',
      note: ev.credential?.note || '',
      completed: Boolean(ev.completed),
      lastCompletedDate: ev.lastCompletedDate || null,
      aiEstimated: Boolean(ev.aiEstimated),
      placedGapId: null,
    };
  }

  function convertNativeBlockToV4(b) {
    const wd = G.weekDayFromIso ? G.weekDayFromIso(b.date) : { week: G.currentTermWeek(), day: G.todayWeekday() };
    const startMin = Number(b.startMin) || 0;
    const endMin = Number(b.endMin) || (startMin + 30);
    return {
      id: b.id || (b.eventId + '-' + b.date + '-' + startMin),
      eventId: b.eventId,
      gapId: b.gapId,
      start: startMin,
      duration: Math.max(1, endMin - startMin),
      date: b.date,
      week: wd.week,
      day: wd.day,
      partIndex: b.partIndex || 1,
      partTotal: b.partTotal || 1,
      status: b.status || 'placed',
      title: b.title || '',
      kind: b.kind || '',
      ruleId: b.ruleId || '',
      campusId: b.campusId || G.state.campus?.id || '',
      source: b.source === 'auto' ? 'auto' : 'manual',
      updatedAt: b.updatedAt || '',
    };
  }

  function convertV4BlockToNative(p, fallbackDate) {
    const date = p.date || fallbackDate || G.dateForWeekDay(G.currentTermWeek(), G.todayWeekday());
    const startMin = Math.round(Number(p.start) || 0);
    const duration = Math.max(1, Math.round(Number(p.duration) || 15));
    return {
      id: p.id || (p.eventId + '-' + date + '-' + startMin),
      eventId: p.eventId,
      date,
      gapId: p.gapId || ('gap-' + date + '-' + startMin + '-' + (startMin + duration)),
      startMin,
      endMin: Math.min(1440, startMin + duration),
      partIndex: p.partIndex || 1,
      partTotal: p.partTotal || 1,
      status: p.status === 'done' || p.status === 'bumped' ? p.status : 'placed',
      ...(p.title ? { title: p.title } : {}),
      ...(p.kind ? { kind: p.kind } : {}),
      ...(p.ruleId ? { ruleId: p.ruleId } : {}),
      campusId: p.campusId || G.state.campus?.id || '',
      source: p.source === 'auto' ? 'auto' : 'manual',
    };
  }

  G.completeFocusSessionNative = async (params) => {
    const result = await callNative('completeFocusSession', params);
    if (Array.isArray(result.events)) G.state.events = result.events.map(convertNativeEventToV4);
    if (Array.isArray(result.scheduledBlocks)) G.state.placed = filterBlocksForActiveCampus(result.scheduledBlocks);
    if (result.sampleSummary) G.sampleSummary = result.sampleSummary;
    G.render();
    return result;
  };

  function applyCampusesFromNative(campuses, activeCampusId) {
    if (!Array.isArray(campuses) || campuses.length === 0) return;
    const existingById = new Map();
    if (G.state.campus?.id) existingById.set(G.state.campus.id, G.state.campus);
    for (const [id, prof] of Object.entries(G.state.profiles || {})) {
      if (prof && !existingById.has(id)) existingById.set(id, prof);
    }
    const targetId = campuses.some((item) => item.id === activeCampusId)
      ? activeCampusId
      : (campuses.some((item) => item.id === G.state.campus?.id) ? G.state.campus.id : campuses[0].id);
    if (targetId !== G.state.campus?.id) resetScheduleImport();
    const nextProfiles = {};
    const nextOrder = [];
    for (const item of campuses) {
      nextOrder.push(item.id);
      const prev = existingById.get(item.id);
      const converted = convertNativeCampusToV4(item, prev);
      if (pendingPeriodSaves.has(item.id) && prev) {
        converted.campus.periodSchedule = prev.periodSchedule;
        converted.campus.schedule = prev.schedule;
      }
      if (item.id === targetId) {
        G.state.campus = converted.campus;
        G.state.closed = converted.closed;
      } else {
        nextProfiles[item.id] = converted.campus;
      }
    }
    G.state.profiles = nextProfiles;
    G.state.campusOrder = nextOrder;
    if (!G.state.campus.nodes.some((n) => n.id === G.state.position)) {
      delete G.state.manualPositionDate;
      G.state.position = G.state.campus.origin || G.state.campus.nodes[0]?.id || '';
    }
  }

  function applyModesFromNative(modes, activeMobilityId) {
    if (!Array.isArray(modes) || modes.length === 0) return;
    G.state.modes = modes.map((m) => ({
      id: m.id,
      name: m.name,
      short: m.short,
      speedKmh: m.speedKmh,
      overheadMin: m.overheadMin,
      stairs: m.allowStairs !== false,
      builtin: Boolean(m.builtin),
    }));
    G.state.speeds = {};
    G.state.overheads = {};
    for (const m of G.state.modes) {
      G.state.speeds[m.id] = m.speedKmh;
      G.state.overheads[m.id] = m.overheadMin;
    }
    if (activeMobilityId && G.state.modes.some((m) => m.id === activeMobilityId)) {
      G.state.mode = activeMobilityId;
      G.state.rain = activeMobilityId === 'snow';
    } else if (!G.state.modes.some((m) => m.id === G.state.mode)) {
      G.state.mode = G.state.modes[0].id;
      G.state.rain = G.state.mode === 'snow';
    }
  }

  function hydrateFromBootstrap(payload) {
    if (!payload || typeof payload !== 'object') return;
    hydrating = true;
    let transientChanged = false;
    try {
      applySafeArea(payload.safeArea);
      N.appVersion = payload.appVersion || N.appVersion;
      N.llm = payload.llm || N.llm;
      N.l3Memories = Array.isArray(payload.l3Memories) ? payload.l3Memories : [];
      N.l3Budget = payload.l3Budget || N.l3Budget;
      N.evolutionProposals = Array.isArray(payload.evolutionProposals) ? payload.evolutionProposals : [];
      if (payload.sampleSummary) {
        G.sampleSummary = payload.sampleSummary;
        N.episodicSampleCount = Number(payload.sampleSummary.campusTotal ?? payload.sampleSummary.totalCount ?? 0);
      } else {
        N.episodicSampleCount = Number(payload.episodicSampleCount) || 0;
      }
      N.offlineReminders = Array.isArray(payload.offlineReminders) ? payload.offlineReminders : [];
      G.state.deletedBuiltinPhrases = payload.deletedBuiltinPhrases || { suggest: [], incident: [] };
    G.state.v2Conflicts = Array.isArray(payload.v2Conflicts) ? payload.v2Conflicts : [];
    G.state.runSummaries = Array.isArray(payload.runSummaries) ? payload.runSummaries : [];
      N.sync = payload.sync || N.sync;
      N.ready = true;

      if (payload.uiSnapshot && typeof payload.uiSnapshot === 'object') {
        const snap = payload.uiSnapshot;
        Object.assign(G.state, snap);
        delete G.state.planMode;
        G.initProfiles(G.state, snap);
      }

      const prefs = payload.prefs;
      N.allowLanSync = prefs?.allowLanSync === true;
      if (prefs) {
        G.state.theme = prefs.theme === 'night' ? 'night' : 'day';
        G.state.motion = ['full', 'calm', 'off'].includes(prefs.motion) ? prefs.motion : 'full';
        G.state.haptic = Boolean(prefs.haptic);
        G.state.sound = Boolean(prefs.sound);
        G.state.notifications = Boolean(prefs.notifications);
        G.state.autoClassView = prefs.autoClassView !== false;
        G.state.liveReminderEnabled = prefs.liveReminderEnabled !== false;
        G.state.floatingCapsuleEnabled = Boolean(prefs.floatingCapsuleEnabled);
        N.livePreferences = {
          liveReminderEnabled: G.state.liveReminderEnabled,
          floatingCapsuleEnabled: G.state.floatingCapsuleEnabled,
        };
        G.state.mapView = prefs.mapView === '2d' ? 'graph' : 'iso';
        G.state.season = prefs.season === 'winter' ? 'winter' : 'summer';
        G.state.periodShift = Number(prefs.periodShiftMin) || 0;
        G.state.threshold = Number(prefs.minGapThresholdMin) || 25;
      }

      const rest = payload.restRules;
      if (rest) {
        G.state.pressure = ['relaxed', 'balanced', 'sprint'].includes(rest.pressure) ? rest.pressure : 'balanced';
        G.state.lunch = G.normalizeLunchTimes([rest.lunchStart || '12:00', rest.lunchEnd || '13:15']).times;
        G.state.quiet = [rest.quietStart || '23:00', rest.quietEnd || '06:30'];
        G.state.focusMax = Math.max(2, Math.min(6, Number(rest.maxConsecutiveBlocks) || 3));
      }

      if (Array.isArray(payload.campuses) && payload.campuses.length > 0) {
        applyCampusesFromNative(payload.campuses, payload.activeCampusId || prefs?.activeCampusId || G.state.campus.id);
      }

      if (Array.isArray(payload.mobilityProfiles) && payload.mobilityProfiles.length > 0) {
        applyModesFromNative(payload.mobilityProfiles, prefs?.activeMobilityId);
      }

      const catalogCampusId = payload.activeCampusId || prefs?.activeCampusId || G.state.campus.id;
      if (catalogCampusId === G.state.campus.id && Array.isArray(payload.courseCatalog)) {
        applyCatalogCoursesFromNative(payload.courseCatalog);
      }
      applyDayOverrides(payload.dayOverrides, catalogCampusId);
      G.rebindCourseNodes?.();

      if (Array.isArray(payload.events) && (payload.eventsInitialized || payload.events.length > 0)) {
        G.state.events = payload.events.map(convertNativeEventToV4);
      }

      if (Array.isArray(payload.scheduledBlocks)) {
        G.state.placed = filterBlocksForActiveCampus(payload.scheduledBlocks);
      }

      G.state.lastAutoUndo = payload.lastUndoEntry || null;
      G.state.autoPreview = null;
      G.state.reviewReport = null;

      if (Array.isArray(payload.customPhrases)) {
        const incident = payload.customPhrases.filter((p) => p.kind === 'incident' && !p.builtin).map((p) => p.text);
        const suggest = payload.customPhrases.filter((p) => p.kind === 'lazy' && !p.builtin).map((p) => p.text);
        G.state.phrases = { incident, suggest };
      }
      if (Array.isArray(payload.planPresets)) G.state.planPresets = payload.planPresets;

      G.state.openSetup = -1;
      updateRedDot();
      const previousReturn = G.state.returnHome;
      const previousStops = previousReturn?.stops;
      const migrated = G.migrateManualPosition?.();
      G.syncLiveState?.(true);
      transientChanged = Boolean(G.reconcileReturnHome?.() || migrated
        || previousReturn !== G.state.returnHome || previousStops !== G.state.returnHome?.stops);
      G.reconcile?.();
      G.render();
      if (!bootedOnce) {
        bootedOnce = true;
        G.boot?.(true);
      }
    } finally {
      hydrating = false;
      if (transientChanged) G.persist?.();
    }
  }

  function queueNativeWrite(write) {
    const result = nativeWrites.then(write);
    nativeWrites = result.catch(() => undefined);
    return result;
  }

  function captureNativeSnapshot(requirePeriodSave = false) {
      G.periods?.();
      G.snapshotCampus?.();
      const s = G.state;
      const snapshot = { ...s };
      delete snapshot.pipelineTimer;
      delete snapshot.parsed;
      delete snapshot.lastDiff;
      delete snapshot.autoPreview;
      delete snapshot.reviewReport;
      delete snapshot.naturalPlanPreview;
      delete snapshot.cyclePreview;
      delete snapshot.activeV2Conflict;
      delete snapshot.agentResult;
      delete snapshot.agentBusy;
      delete snapshot.agentDetailsOpen;
      delete snapshot.agentCommandText;
      delete snapshot.agentCommitFeedback;
      delete snapshot._version;

      return {
        requirePeriodSave,
        snapshot,
        prefs: {
          theme: s.theme,
          motion: s.motion,
          haptic: Boolean(s.haptic),
          sound: Boolean(s.sound),
          notifications: Boolean(s.notifications),
          autoClassView: s.autoClassView !== false,
          liveReminderEnabled: s.liveReminderEnabled !== false,
          floatingCapsuleEnabled: Boolean(s.floatingCapsuleEnabled),
          mapView: s.mapView === 'graph' ? '2d' : '2.5d',
          season: s.season,
          periodShiftMin: Number(s.periodShift) || 0,
          minGapThresholdMin: Number(s.threshold) || 25,
        },
        restRules: {
          pressure: s.pressure,
          lunchStart: s.lunch?.[0] || '12:00',
          lunchEnd: s.lunch?.[1] || '13:15',
          quietStart: s.quiet?.[0] || '23:00',
          quietEnd: s.quiet?.[1] || '06:30',
          maxConsecutiveBlocks: Number(s.focusMax) || 3,
        },
        campus: s.campus,
        closedEdges: s.closed,
        phrases: s.phrases,
      };
  }

  let pendingAutoClassView;
  G.onAutoClassViewChanged = value => { pendingAutoClassView = value; };
  function scheduleNativeSync() {
    if (hydrating || !N.ready) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      void queueNativeWrite(() => callNative('syncUiSnapshot', captureNativeSnapshot())).catch(() => undefined);
    }, 260);
  }

  // 1) 接管持久化、地图变更重绑与触觉反馈
  const origPersist = G.persist;
  G.persist = () => {
    origPersist?.();
    scheduleNativeSync();
  };

  G.persistPresetPhrase = async (method, params) => {
    const result = await callNative(method, params);
    if (result?.deletedBuiltinPhrases) G.state.deletedBuiltinPhrases = result.deletedBuiltinPhrases;
    return result;
  };
  G.nativeCall = callNative;
  G.applyNativePlanBatch = (result, flipPool = []) => {
    if (!result) return;
    const hadCyclePreview = Boolean(G.state.cyclePreview);
    G.state.naturalPlanPreview = null;
    G.state.cyclePreview = null;
    if (Array.isArray(result.allEvents)) G.state.events = result.allEvents.map(convertNativeEventToV4);
    if (Array.isArray(result.allBlocks)) G.state.placed = mergeSyncedBlocksWithPending(result.allBlocks);
    if (result.undoEntry) G.state.lastAutoUndo = result.undoEntry;
    if (Array.isArray(result.todayHabits)) G.state.todayHabits = result.todayHabits;
    if (result.undoEntry) G.state.agentCommitFeedback = { date: result.undoEntry.date, opId: result.undoEntry.opId };
    if (hadCyclePreview) G.close?.();
    G.reconcile?.();
    G.persist();
    flipPool.forEach(finish => finish());
    G.render();
  };

  async function rememberMappedRoom(sourceName, targetName) {
    const res = await callNative('upsertL3Memory', {
      scope: 'MAPPER',
      topicKey: 'room_in_' + G.normPlaceKey(sourceName),
      text: sourceName + '属于' + targetName + '，勿单独建楼',
    });
    N.l3Memories = res.l3Memories || [];
    N.l3Budget = res.l3Budget || N.l3Budget;
  }

  G.onCampusNodeMerged = async (result) => {
    clearTimeout(syncTimer);
    G.rebindCourseNodes?.();
    origPersist?.();
    const catalog = captureCourseCatalog();
    const campusId = catalog.targetCampusId;
    const snapshot = JSON.parse(JSON.stringify({ ...captureNativeSnapshot(), requireCampusSave: true }));
    const events = result.reboundEvents.map(event => ({ ...event, campusId }));
    const bindings = events.map(({ id, nodeId, placeName }) => [id, { campusId, nodeId, placeName }]);
    pendingCampusMerges.set(campusId, snapshot);
    for (const [id, binding] of bindings) pendingReboundEvents.set(id, binding);
    lastLocalCourseSyncAt = Date.now();
    try {
      return await queueNativeWrite(async () => {
        await callNative('syncUiSnapshot', snapshot);
        for (const event of events) await callNative('upsertEvent', { event });
        await G.syncCoursesToNative({ queuedCatalog: catalog });
        try {
          await rememberMappedRoom(result.sourceName, result.targetName);
          return { saved: true };
        } catch (error) {
          return { saved: true, memoryError: error.message };
        }
      });
    } catch (error) {
      G.toast('建筑归并未能完整保存 · ' + error.message);
      return { saved: false };
    } finally {
      if (pendingCampusMerges.get(campusId) === snapshot) pendingCampusMerges.delete(campusId);
      for (const [id, binding] of bindings) {
        if (pendingReboundEvents.get(id) === binding) pendingReboundEvents.delete(id);
      }
      G.rebindCourseNodes?.();
      G.reconcile?.();
      G.syncCampusDisplay?.();
      G.render();
    }
  };

  const origAfterMapChange = G.afterMapChange;
  G.afterMapChange = (deletedId) => {
    const campusId = G.state.campus.id;
    const detached = deletedId && G.state.events.filter(event => event.nodeId === deletedId
      && (!event.campusId || event.campusId === campusId));
    const affectedCourse = deletedId && G.courseRows().some(course => course.nodeId === deletedId);
    origAfterMapChange?.(deletedId);
    const bound = G.rebindCourseNodes ? G.rebindCourseNodes() : 0;
    for (const event of detached || []) {
      const params = { event: { ...event, campusId, nodeId: null } };
      void queueNativeWrite(() => callNative('upsertEvent', params))
        .catch(error => G.toast('事件解绑未保存 · ' + error.message));
    }
    if (bound > 0 || affectedCourse) G.syncCoursesToNative?.();
  };

  G.feedback = (kind = 'tap') => {
    if (!G.state.haptic) return;
    void callNative('haptic', { kind, enabled: true }).catch(() => undefined);
  };

  // 2) 增强顶栏状态字样、返回手势状态与 AgentTrace 展示
  const origRender = G.render;
  function syncFocusForLive() {
    const focus = G.state.phase === 'focus' ? G.state.focus : null;
    const payload = focus ? {
      eventId: focus.eventId,
      title: focus.title,
      status: focus.status === 'paused' ? 'paused' : 'running',
      startedAtMs: Number(focus.startedAtMs) || Date.now(),
      elapsedMs: Math.max(0, Number(focus.elapsedMs) || 0),
      plannedMin: Math.max(1, Number(focus.plannedMin) || 1),
      extraMin: Math.max(0, Number(focus.extraMin) || 0),
    } : null;
    const signature = JSON.stringify(payload);
    if (signature === lastFocusForLive) return;
    lastFocusForLive = signature;
    void callNative('syncFocusForLive', { focusSession: payload }).catch(() => undefined);
  }

  G.render = (focus = false) => {
    origRender(focus);
    syncFocusForLive();
    const device = document.querySelector('#device');
    const risk = device?.dataset.risk === 'critical';
    const statusEl = document.querySelector('#system-status');
    if (statusEl) {
      statusEl.innerHTML = '<i class="lamp"></i> ' + (risk ? 'ALERT // CRITICAL' : 'LOCAL SQLITE');
    }
    const poolSmall = document.querySelector('#screen .event-pool-list')?.closest('.section')?.querySelector('.line small');
    if (poolSmall && poolSmall.textContent === 'LOCAL PREVIEW') {
      poolSmall.textContent = 'SQLITE V2';
    }
    negotiationSession();
    notifyBackState();
  };

  const origSheet = G.sheet;
  G.sheet = (eyebrow, title, body) => {
    origSheet(eyebrow, title, body);
    notifyBackState();
  };

  const origClose = G.close;
  G.close = () => {
    pendingScheduleImport = null;
    origClose();
    notifyBackState();
  };

  function negotiationSession() {
    const campusId = G.state.campus?.id;
    const todayIso = G.localTodayIso?.() ?? new Date().toLocaleDateString('sv-SE');
    if (N.negotiationSession?.campusId !== campusId || N.negotiationSession?.todayIso !== todayIso) {
      N.negotiationSession = { campusId, todayIso };
      N.l1History = [];
      N.pendingNegotiation = null;
      N.lastAgentTrace = null;
      G.state.lastDiff = null;
      G.state.hardLocked = false;
    }
    return N.negotiationSession;
  }
  G.getNativePlanTrace = () => {
    negotiationSession();
    return N.lastAgentTrace;
  };

  // 3) 主题在斜切双门的全遮中点提交后，再同步 Android 原生状态栏颜色。
  // app.js 在提交主题后调用此钩子，避免定时器和门板时序漂移。
  G.onThemeCommitted = (theme) => {
    void callNative('setTheme', { theme }).catch(() => undefined);
  };

  // 4) 01 行程采样直连 SQLite episodic_samples（含 isIncident 隔离）
  const syncSampleFromRes = (res) => {
    if (res?.sampleSummary) {
      G.sampleSummary = res.sampleSummary;
      N.episodicSampleCount = Number(res.sampleSummary.campusTotal ?? res.sampleSummary.totalCount ?? 0);
    } else if (typeof res?.episodicSampleCount === 'number') {
      N.episodicSampleCount = res.episodicSampleCount;
    }
  };

  const origArrive = G.actions.arrive;
  G.actions.arrive = (...args) => {
    const s = G.state;
    if (s.phase !== 'travel') return;
    const fromId = s.position;
    const stop = G.currentTripStop();
    const estimate = stop ? (G.directLegEstimate
      ? G.directLegEstimate(fromId, stop.nodeId).duration : G.shortest(fromId, stop.nodeId).duration) : Infinity;
    const expectedMin = Number.isFinite(estimate) ? Math.max(1, Math.ceil(estimate)) : 5;
    const elapsedMin = Math.max(1, Math.round((Date.now() - s.legAt) / 60000) || expectedMin);
    origArrive(...args);
    if (stop && Number.isFinite(estimate) && s.phase === 'handle') {
      N.handlingSample = { stopId: G.tripStopId(stop), arrivedAt: Date.now() };
      if (fromId === stop.nodeId) return;
      void callNative('recordSample', {
        kind: 'travel',
        expectedMin,
        actualMin: elapsedMin,
        fromNodeId: fromId,
        toNodeId: stop.nodeId,
        mobilityId: G.activeMode()?.id || s.mode,
        isIncident: Boolean(N.incidentActive),
      }).then(syncSampleFromRes).catch(() => undefined);
    }
  };

  const origClear = G.actions.clear;
  G.actions.clear = (...args) => {
    const s = G.state;
    if (s.phase !== 'handle') return;
    const stop = G.currentTripStop();
    const expectedMin = stop?.estHandleMin ?? 0;
    const startedAt = N.handlingSample?.stopId === G.tripStopId(stop) ? N.handlingSample?.arrivedAt : null;
    const station = s.campus.nodes.find(node => node.id === stop?.nodeId);
    const arrived = new Date(startedAt ?? Date.now());
    const baseline = G.resolveNodeQueueMinutes(station, arrived.getHours() * 60 + arrived.getMinutes());
    const actualMin = startedAt ? (Date.now() - startedAt) / 60000 - baseline - (Number(s.queue) || 0) : 0;
    origClear(...args);
    N.handlingSample = null;
    if (stop && expectedMin > 0 && actualMin > 0) {
      void callNative('recordSample', {
        kind: 'handle',
        expectedMin,
        actualMin,
        toNodeId: stop.nodeId,
        mobilityId: G.activeMode()?.id || s.mode,
        isIncident: Boolean(N.incidentActive),
      }).then(syncSampleFromRes).catch(() => undefined);
    }
    N.incidentActive = false;
  };

  const origQueue = G.actions.queue;
  G.actions.queue = (v, ...rest) => {
    const stop = G.currentTripStop();
    origQueue(v, ...rest);
    if (stop) {
      const delta = Math.max(1, Number(v) || 10);
      const station = G.state.campus.nodes.find(node => node.id === stop.nodeId);
      const arrived = new Date(N.handlingSample?.stopId === G.tripStopId(stop) ? N.handlingSample.arrivedAt : Date.now());
      const baseline = G.resolveNodeQueueMinutes(station, arrived.getHours() * 60 + arrived.getMinutes(), 5);
      void callNative('recordSample', {
        kind: 'queue',
        expectedMin: baseline,
        actualMin: baseline + delta,
        toNodeId: stop.nodeId,
        mobilityId: G.activeMode()?.id || G.state.mode,
        isIncident: Boolean(N.incidentActive),
      }).then(syncSampleFromRes).catch(() => undefined);
    }
  };

  const origIncidentSubmit = G.actions['incident-submit'];
  G.actions['incident-submit'] = (...args) => {
    if (!G.currentRoutePreview?.()) N.incidentActive = true;
    origIncidentSubmit(...args);
  };

  // 4.5) 显式事务型 RPC 挂钩：多校区 CRUD / 通行方式 CRUD / 事件池 CRUD / 日程同步 / 预览与撤回
  G.onSelectCampus = async (id) => {
    if (!id || id === G.state.campus?.id || N.busy.campus) return;
    N.busy.campus = true;
    try {
      const res = await callNative('selectCampus', { id });
      applyCampusesFromNative(res.campuses, res.activeCampusId || id);
      if (Array.isArray(res.courseCatalog)) {
        applyCatalogCoursesFromNative(res.courseCatalog);
      }
      if (Array.isArray(res.scheduledBlocks)) {
        G.state.placed = filterBlocksForActiveCampus(res.scheduledBlocks);
      }
      if (res.sampleSummary) {
        G.sampleSummary = res.sampleSummary;
        N.episodicSampleCount = Number(res.sampleSummary.campusTotal ?? res.sampleSummary.totalCount ?? 0);
      }
      G.state.autoPreview = null;
      G.state.reviewReport = null;
      G.state.phase = 'idle';
      G.state.stop = 0;
      G.state.omit = [];
      G.state.omitIds = [];
      G.state.activeStopIds = null;
      G.state.activeBlockTarget = null;
      G.state.routeLegModes = {};
      G.state.routeOrder = null;
      G.state.routeExcludedEventIds = [];
      G.state.routeSkippedEventIds = [];
      G.rebindCourseNodes?.();
      G.reconcile?.();
      G.close();
      G.render();
      G.toast('已切换校区：' + G.state.campus.school + ' · ' + G.state.campus.name);
    } catch (err) {
      G.toast(err.message || '切换校区失败');
    } finally {
      N.busy.campus = false;
    }
  };

  G.onCreateCampus = async (payload) => {
    if (N.busy.campus) return;
    N.busy.campus = true;
    try {
      const res = await callNative('createCampus', payload);
      applyCampusesFromNative(res.campuses, res.activeCampusId || res.campus?.id);
      G.state.campus.manualCourses = [];
      if (Array.isArray(res.scheduledBlocks)) {
        G.state.placed = filterBlocksForActiveCampus(res.scheduledBlocks);
      } else {
        G.state.placed = [];
      }
      G.state.autoPreview = null;
      G.state.reviewReport = null;
      G.state.phase = 'idle';
      G.state.stop = 0;
      G.state.omit = [];
      G.reconcile?.();
      G.close();
      G.render();
      G.toast('已新建并切换校区：' + G.state.campus.school + ' · ' + G.state.campus.name);
    } catch (err) {
      G.toast(err.message || '新建校区失败');
    } finally {
      N.busy.campus = false;
    }
  };

  G.onDeleteCampus = async (id) => {
    if (!id || N.busy.campus) return;
    N.busy.campus = true;
    try {
      const res = await callNative('deleteCampus', { id });
      applyCampusesFromNative(res.campuses, res.activeCampusId);
      if (Array.isArray(res.courseCatalog)) {
        applyCatalogCoursesFromNative(res.courseCatalog);
      }
      if (Array.isArray(res.scheduledBlocks)) {
        G.state.placed = filterBlocksForActiveCampus(res.scheduledBlocks);
      }
      if (res.sampleSummary) {
        G.sampleSummary = res.sampleSummary;
        N.episodicSampleCount = Number(res.sampleSummary.campusTotal ?? res.sampleSummary.totalCount ?? 0);
      }
      G.state.autoPreview = null;
      G.state.reviewReport = null;
      G.state.phase = 'idle';
      G.state.stop = 0;
      G.state.omit = [];
      G.state.omitIds = [];
      G.state.activeStopIds = null;
      G.state.activeBlockTarget = null;
      G.state.routeLegModes = {};
      G.state.routeOrder = null;
      G.state.routeExcludedEventIds = [];
      G.state.routeSkippedEventIds = [];
      G.rebindCourseNodes?.();
      G.reconcile?.();
      G.close();
      G.render();
      G.toast('已删除校区，当前切换至 ' + G.state.campus.school + ' · ' + G.state.campus.name);
    } catch (err) {
      G.toast(err.message || '删除校区失败');
    } finally {
      N.busy.campus = false;
    }
  };

  G.onSaveMobility = async (m) => {
    if (N.busy.mobility) return;
    N.busy.mobility = true;
    try {
      const res = await callNative('upsertMobilityProfile', {
        id: m.id,
        name: m.name,
        short: m.short,
        speedKmh: m.speedKmh,
        overheadMin: m.overheadMin,
        allowStairs: m.stairs !== false,
        builtin: Boolean(m.builtin),
      });
      applyModesFromNative(res.mobilityProfiles, res.activeMobilityId);
      G.close();
      G.render();
      G.toast('通行方式已写入 SQLite');
    } catch (err) {
      G.toast(err.message || '保存通行方式失败');
    } finally {
      N.busy.mobility = false;
    }
  };

  G.onDeleteMobility = async (id) => {
    if (!id || N.busy.mobility) return;
    N.busy.mobility = true;
    try {
      const res = await callNative('deleteMobilityProfile', { id });
      applyModesFromNative(res.mobilityProfiles, res.activeMobilityId);
      G.close();
      G.render();
      G.toast('已删除通行方式，当前切换至 ' + (G.activeMode()?.name || '默认方式'));
    } catch (err) {
      G.toast(err.message || '删除通行方式失败');
    } finally {
      N.busy.mobility = false;
    }
  };

  G.onSelectMobility = (id) => {
    if (!id) return;
    void callNative('selectMobilityProfile', { id }).catch((err) => {
      G.toast(err.message || '切换通行方式失败');
    });
  };

  G.onUpsertEvent = async (ev, opts = {}) => {
    try {
      await queueNativeWrite(async () => {
        const previous = G.state.events.find(event=>event.id===ev.id);
        const campusId = G.state.campus?.id;
        const res = await callNative('upsertEvent', { event: ev });
        if (G.state.campus?.id !== campusId) return;
        if (Array.isArray(res.events)) G.state.events = res.events.map(convertNativeEventToV4);
        const saved = G.state.events.find(event=>event.id===ev.id)||ev;
        const included = G.applyEventRouteSave(previous,saved,opts);
        if (opts.closeSheet) G.close();
        G.refreshAfterChange();
        G.toast(included?(opts.toast || '事件已保存至 SQLite'):'事件已保存至 SQLite · 原返程已结束');
      });
    } catch (err) {
      G.toast(err.message || '保存事件失败');
    }
  };

  G.onDeleteEvent = async (id) => {
    const dates = datesForEvent(id);
    const flipPool = G.captureEventPoolDeletion?.(id);
    try {
      await runScheduleWrite('deleteEvent',{id},dates,(res,campusId)=>{
        if (Array.isArray(res.events)) G.state.events = res.events.map(convertNativeEventToV4).filter(event=>event.id!==id);
        else G.state.events = G.state.events.filter(event=>event.id!==id);
        G.removeEventReferences(id);
        applyScheduleBlocks(res.scheduledBlocks,dates,campusId);
        G.close();
        G.refreshAfterChange();
        flipPool?.();
        G.toast('事件已删除');
      });
    } catch (err) {
      G.toast(err.message || '删除事件失败');
    }
  };

  G.onDateBlocksChanged = (date) => {
    const campusId = G.state.campus?.id;
    if (!date || !campusId || !G.canEditDateBlocks()) return;
    const key = dateBlockKey(campusId,date);
    const blocks = (G.state.placed||[]).filter(p=>p.date===date&&(!p.campusId||p.campusId===campusId))
      .map(p=>convertV4BlockToNative(p,date));
    const version = ++dateBlockVersion, generation = dateBlockGeneration;
    const guard = {campusId,date,blocks:blocks.map(convertNativeBlockToV4),pending:true};
    dateBlockSyncGuards.set(key,guard);
    const current = () => dateBlockGeneration===generation && G.state.campus?.id===campusId && dateBlockSyncGuards.get(key)===guard;
    return queueNativeWrite(async () => {
      if (!current()) return;
      try {
        const result = await callNative('syncDateBlocks', { date, blocks, expectedCampusId:campusId, version, sessionId:dateBlockSessionId });
        if (!current()) return;
        if (result.version !== version || result.campusId !== campusId || result.date !== date || !Array.isArray(result.blocks)) {
          await rereadDateBlocks(campusId,date,current);
          return;
        }
        const authoritative = filterBlocksForActiveCampus(result.blocks);
        const changed = dateBlockSignature(authoritative)!==dateBlockSignature(guard.blocks);
        guard.pending=false;
        guard.blocks=authoritative;
        if (changed) {
          G.state.placed=[...G.state.placed.filter(block=>block.date!==date),...authoritative];
          G.refreshAfterChange();
        }
      } catch (err) {
        if (!current()) return;
        await rereadDateBlocks(campusId,date,current).catch(()=>{
          if(current())clearDateBlockGuards(campusId,[date]);
        });
        G.toast(err.message || '日程积木同步失败');
      }
    });
  };

  G.onReviewSchedule = async () => {
    const session = negotiationSession();
    if (N.busy.review) return;
    N.busy.review = true;
    try {
      const date = G.localTodayIso ? G.localTodayIso() : G.dateForWeekDay(G.currentTermWeek(), G.todayWeekday());
      const res = await callNative('reviewSchedule', { date });
      if (negotiationSession() !== session) return;
      N.lastAgentTrace = res.trace || null;
      G.state.reviewReport = {
        date: res.date || date,
        issues: Array.isArray(res.auditErrors) ? res.auditErrors : [],
        summary: res.summary || '只读复核完成（未改动任何日程）',
      };
      G.render();
      G.toast(G.state.reviewReport.summary);
    } catch (err) {
      G.toast(err.message || '只读复核失败');
    } finally {
      N.busy.review = false;
    }
  };

  G.onAutoPreview = async () => {
    const session = negotiationSession();
    if (N.busy.auto) return;
    N.busy.auto = true;
    G.toast('正在生成本机防卷排程预览（只读不写入）…');
    try {
      const date = G.localTodayIso ? G.localTodayIso() : G.dateForWeekDay(G.currentTermWeek(), G.todayWeekday());
      const res = await callNative('autoSchedule', { date, pressure: G.state.pressure });
      if (negotiationSession() !== session) return;
      N.lastAgentTrace = res.trace || null;
      G.state.autoPreview = {
        previewId: res.previewId,
        campusId: res.campusId,
        ddlLocked: Boolean(res.ddlLocked),
        dryRun: true,
        date: res.date || date,
        nowMin: res.nowMin ?? null,
        blocks: Array.isArray(res.placedBlocks) ? res.placedBlocks : [],
        deferredEventIds: Array.isArray(res.deferredEventIds) ? res.deferredEventIds : [],
        summary: res.summary || { totalUsableMin: 0, plannedMin: 0, freeRestMin: 0 },
        auditErrors: Array.isArray(res.auditErrors) ? res.auditErrors : [],
      };
      G.render();
      const cnt = G.state.autoPreview.blocks.length;
      G.toast(res.ddlLocked || res.auditErrors?.length ? "Tier 3 审计已拦截" : cnt > 0
        ? ('已生成 ' + cnt + ' 块排程预览（留白 ' + (res.summary?.freeRestMin ?? 0) + ' 分）· 请确认写入')
        : '当前目标日后续无足够可用空窗或事件已全部排完');
    } catch (err) {
      G.toast(err.message || '生成排程预览失败');
    } finally {
      N.busy.auto = false;
    }
  };

  G.onCommitAutoPreview = async (preview) => {
    if (N.busy.commit || !preview?.previewId || preview.ddlLocked || preview.auditErrors?.length) return;
    N.busy.commit = true;
    try {
      const dates = [...new Set([preview.date,...(preview.blocks||[]).map(block=>block.date)].filter(Boolean))];
      await runScheduleWrite('commitAutoSchedule',{previewId:preview.previewId,campusId:preview.campusId},dates,(res,campusId)=>{
      applyScheduleBlocks(res.allBlocks,[res.date],campusId);
      G.state.lastAutoUndo = res.undoEntry || null;
      G.state.autoPreview = null;
      G.refreshAfterChange();
      G.toast('已写入日程安排（' + (res.committedCount ?? 0) + ' 块）· 支持一键撤回');
      });
    } catch (err) {
      G.toast(err.message || '写入日程安排失败');
    } finally {
      N.busy.commit = false;
    }
  };

  G.onUndoAutoSchedule = async (opId) => {
    if (N.busy.undo) return;
    N.busy.undo = true;
    try {
      const dates = [G.state.lastAutoUndo?.date].filter(Boolean);
      await runScheduleWrite('undoScheduleOp',opId?{opId}:{},dates,(res,campusId)=>{
        applyScheduleBlocks(res.allBlocks,dates,campusId);
        G.state.lastAutoUndo = res.lastUndoEntry || null;
        G.refreshAfterChange();
        G.toast('已撤回：' + (res.undoneLabel || '本次 AI 排程'));
      });
    } catch (err) {
      G.toast(err.message || '撤回 AI 排程失败');
    } finally {
      N.busy.undo = false;
    }
  };

  // 5) 03 规划：真实 02C ESTIMATOR / L1 多轮协商与 DDL LOCK
  G.actions.ingest = async () => {
    const input = document.querySelector('#ingest-input');
    const text = input?.value?.trim() || '';
    if (!text) return G.toast('请先输入一句话事件');
    if (N.busy.ingest) return;
    N.busy.ingest = true;
    G.toast('02C ESTIMATOR 语义解析中…');
    try {
      const res = await callNative('estimateEvent', { text });
      const ev = res.event;
      const type = ['cycle', 'ddl', 'fixed', 'habit', 'errand'].includes(ev.category) ? ev.category : 'cycle';
      const tags = Array.isArray(res.tags) && res.tags.length
        ? [...res.tags]
        : [G.types[type] || type, ev.placeName || '跨校区', '预计 ' + ev.durationMin + ' 分钟'];
      tags.push(res.engine === 'llm' ? 'AI估 · ' + (res.model || 'LLM') : '本机确定性解析');
      G.state.parsed = {
        text,
        title: ev.title,
        duration: ev.durationMin,
        type,
        nodeId: ev.nodeId || null,
        placeName: ev.placeName || '',
        priority: ev.priority,
        deadlineText: ev.deadlineText,
        deadlineIso: ev.deadlineIso,
        pickupCode: ev.credential?.code || null,
        credential: ev.credential?.kind || 'plain',
        note: ev.credential?.note || '',
        tags,
      };
      if (input) {
        input.classList.remove('scan');
        if (G.fullMotion()) {
          requestAnimationFrame(() => {
            if (input.isConnected) input.classList.add('scan');
          });
        }
      }
      G.render();
      G.toast((res.engine === 'llm' ? 'AI 估算完成' : '本机解析完成') + ' │ 可删减标签后加入事件池');
    } catch (err) {
      G.toast(err.message || '事件解析失败');
    } finally {
      N.busy.ingest = false;
    }
  };

  G.actions.send = async () => {
    const input = document.querySelector('#comms-input');
    const text = input?.value?.trim() || '';
    if (!text) return G.toast('请先输入一条排程意图');
    if (N.busy.negotiate) return;
    N.busy.negotiate = true;
    const session = negotiationSession();
    N.pendingNegotiation = null;
    G.state.lastDiff = null;
    G.render();
    G.toast('多轮协商与零记忆审计中…');
    try {
      const res = await callNative('negotiateLazy', { ...session, text, l1History: N.l1History });
      if (negotiationSession() !== session || res.todayIso !== session.todayIso || res.campusId !== session.campusId) return;
      N.l1History = Array.isArray(res.history) ? res.history.slice(-12) : N.l1History;
      N.lastAgentTrace = res.trace || null;
      const hasChanges = Array.isArray(res.diffs) && res.diffs.some(diff => ['add', 'split', 'resize', 'defer'].includes(diff?.kind));
      const canAdopt = Boolean(hasChanges && res.draftId && (res.canApplyCompromise || !res.ddlLocked) && !res.auditErrors?.length);
      const supervisor = res.trace?.steps?.find(step => step.roleCode === 'SUPERVISOR' && step.engine === 'deterministic');
      const fallbackReason = supervisor?.summary?.replace(/^(?:已降级为|已回退)本机规则[:：]\s*/, '').trim();
      N.pendingNegotiation = canAdopt ? { draftId: res.draftId, campusId: res.campusId } : null;
      G.state.lastDiff = {
        reply: res.reply,
        canAdopt,
        diff: hasChanges ? res.diffSummary || '已生成确定性排程调整方案' : '日程无变更。',
        fallbackReason,
        hard: Boolean(res.ddlLocked),
      };
      G.state.hardLocked = Boolean(res.ddlLocked);
      G.render();
      G.markMotion(document.querySelector('.comms-reply'), 'reply');
      G.toast(res.ddlLocked ? 'DDL LOCK 触发 · 硬截止保持锁定' : hasChanges ? '本轮协商方案已就绪' : '本轮日程无变更');
    } catch (err) {
      G.toast(err.message || '协商处理失败');
    } finally {
      N.busy.negotiate = false;
    }
  };

  G.actions.adopt = async () => {
    const session = negotiationSession();
    const draft = N.pendingNegotiation;
    if (!draft || N.busy.adopt) return;
    N.busy.adopt = true;
    try {
      await runScheduleWrite('commitNegotiation',{draftId:draft.draftId,campusId:draft.campusId},draft.dates||null,(res,campusId)=>{
      if (!res?.committed) throw new Error('协商调整未写入。');
      if (negotiationSession() !== session) return;
      if (Array.isArray(res.events)) G.state.events = res.events.map(convertNativeEventToV4);
      applyScheduleBlocks(res.allBlocks,res.dates||draft.dates,campusId);
      syncSampleFromRes(res);
      G.state.hardLocked = false;
      G.state.lastDiff = null;
      G.refreshAfterChange();
      G.toast('协商调整已写入，已记录 1 条情景样本');
      });
    } catch (err) {
      if (negotiationSession() === session && G.state.lastDiff) G.state.lastDiff.canAdopt = false;
      G.toast(err.message || '写入协商结果失败');
    } finally {
      if (N.pendingNegotiation === draft) N.pendingNegotiation = null;
      N.busy.adopt = false;
      G.render();
    }
  };

  // 6) 04 我的：完整保留 V4 的 7 栏平滑 CSS fold-grid 手风琴，全部接入真实原生能力
  const setupTitles = [
    '外观、动效与通知',
    '课表导入与作息节次',
    '校园地图与路网配置',
    '通行方式与速度校准',
    '休息防卷保护与排程风格',
    'AI 多级智能体、分层记忆与进化中心',
    '数据备份与直连同步',
  ];

  function toggleHtml(id, label, value) {
    return '<label class="pref-toggle">' + label + '<input type="checkbox" data-toggle="' + id + '" ' + (value ? 'checked' : '') + '><i></i></label>';
  }

  function formatReminderTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '--:--';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function refreshLiveReminderStatus(force = false) {
    if (N.liveStatusLoading || !N.ready) return;
    if (!force && N.liveStatusLoaded && Date.now() - N.liveStatusCheckedAt < 15000) return;
    N.liveStatusLoading = true;
    callNative('getLiveReminderStatus').then((result) => {
      N.liveCapabilities = result?.capabilities || N.liveCapabilities;
      N.liveSnapshot = result?.snapshot || N.liveSnapshot;
      N.livePreferences = {
        liveReminderEnabled: result?.prefs?.liveReminderEnabled !== false,
        floatingCapsuleEnabled: Boolean(result?.prefs?.floatingCapsuleEnabled),
      };
      G.state.liveReminderEnabled = N.livePreferences.liveReminderEnabled;
      G.state.floatingCapsuleEnabled = N.livePreferences.floatingCapsuleEnabled;
      N.liveStatusLoaded = true;
      N.liveStatusCheckedAt = Date.now();
    }).catch(() => {
      N.liveStatusLoaded = true;
      N.liveStatusCheckedAt = Date.now();
    }).finally(() => {
      N.liveStatusLoading = false;
      if (G.state.page === 'setup' && G.state.openSetup === 0) G.render();
    });
  }

  function syncStatusLabel(status) {
    return ({
      loading: '初始化中',
      unpaired: '未配对（纯本机离线可用）',
      offline: '已配对 · 当前离线',
      syncing: '直连同步中…',
      synced: '已与电脑同步',
      conflict: '存在同步冲突',
    })[status] || status;
  }

  const l3ScopeLabels = {
    PLANNER: '排程师 · PLANNER',
    SUPERVISOR: '总控协商 · SUPERVISOR',
    MAPPER: '建图专员 · MAPPER',
    ESTIMATOR: '事件估算 · ESTIMATOR',
  };
  const l2KindLabels = { travel: '通行', queue: '排队', handle: '办理', focus: '专注', negotiate: '协商' };
  const l2TaskLabels = { ddl: '截止任务', fixed: '固定事件', errand: '顺路事务', cycle: '周期任务', habit: '习惯' };
  const l2Scopes = { campus: '本校区', all: '全库' };
  const l2Filters = { all: '全部', valid: '有效', excluded: '突发与离群' };
  let l2Manager;

  const isExcludedSample = (sample) => sample.isIncident || sample.isOutlier;
  const l2ScopeParams = (manager) => manager.scope === 'campus' ? { campusId: manager.campusId } : {};

  function sampleLocalTime(value) {
    const date = new Date(value);
    if (!value || !Number.isFinite(date.getTime())) return '时间未知';
    const pad = (part) => String(part).padStart(2, '0');
    return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' '
      + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function l2SampleRow(sample, disabled) {
    const status = sample.isIncident ? ['alert', '突发已隔离']
      : sample.isOutlier ? ['outlier', '离群已隔离'] : ['ok', '有效'];
    const building = [...new Set([sample.fromName, sample.toName].filter(Boolean))].join(' → ');
    const context = [building, sample.mobilityName, l2TaskLabels[sample.taskType], sample.eventTitle,
      sample.campusName || '未知校区'].filter(Boolean).join(' · ');
    const minutes = (value) => Number.isFinite(value) ? value : '—';
    return '<li class="sg-l2-sample"><div class="sg-l2-detail">'
      + '<div class="sg-l2-meta"><span class="sg-native-badge">' + (l2KindLabels[sample.kind] || '样本') + '</span>'
      + '<time>' + sampleLocalTime(sample.recordedAt) + '</time></div>'
      + '<div class="sg-l2-context">' + G.esc(context) + '</div>'
      + '<div class="sg-l2-meta"><small>预估 ' + minutes(sample.expectedMin) + ' 分 → 实测 ' + minutes(sample.actualMin) + ' 分</small>'
      + '<span class="sg-native-badge ' + status[0] + '">' + status[1] + '</span></div></div>'
      + '<button type="button" class="sg-l2-delete" data-action="l2-sample-delete" data-value="' + G.esc(sample.id) + '"'
      + disabled + '>删除</button></li>';
  }

  function renderL2Samples(manager) {
    if (!manager.panel.isConnected) return;
    const { rows, filter, scope, busy, error } = manager;
    const disabled = busy ? ' disabled' : '';
    const chips = (action, label, options, selected) => '<div class="sg-l2-chips" role="group" aria-label="' + label + '">'
      + Object.entries(options).map(([id, text]) => '<button type="button" data-action="' + action + '" data-value="' + id
        + '" aria-pressed="' + (id === selected) + '"' + disabled + '>' + text + '</button>').join('') + '</div>';
    const visible = rows.filter((sample) => filter === 'all' || (filter === 'excluded' ? isExcludedSample(sample) : !isExcludedSample(sample)));
    const list = visible.length ? '<ul class="sg-l2-list">' + visible.map((row) => l2SampleRow(row, disabled)).join('') + '</ul>' : '';
    const notice = error ? G.esc(error) : busy ? '正在更新样本…' : visible.length ? '共 ' + visible.length + ' 条样本' : '当前筛选下暂无样本';
    manager.panel.innerHTML = chips('l2-samples-scope', '样本范围', l2Scopes, scope)
      + chips('l2-samples-filter', '样本状态', l2Filters, filter)
      + '<div class="sg-l2-cleanup"><small>仅清理当前范围内的隔离样本，保留有效样本。</small>'
      + '<button type="button" class="secondary" data-action="l2-samples-clear"'
      + (busy || error || !rows.some(isExcludedSample) ? ' disabled' : '') + '>清理突发与离群样本</button></div>'
      + '<small class="muted" role="status">' + notice + '</small>'
      + (error ? G.btn('l2-samples-retry', '重新加载', '', 'text-btn') : list);
  }

  async function loadL2Samples(manager) {
    manager.busy = true;
    manager.error = '';
    renderL2Samples(manager);
    try {
      manager.rows = await callNative('listEpisodicSamples', l2ScopeParams(manager));
    } catch (err) {
      manager.rows = [];
      manager.error = err.message || '读取 L2 样本失败';
    } finally {
      manager.busy = false;
      renderL2Samples(manager);
    }
  }

  async function mutateL2Samples(method, params, success) {
    const manager = l2Manager;
    if (!manager?.panel.isConnected || manager.busy) return;
    manager.busy = true;
    renderL2Samples(manager);
    try {
      const result = await callNative(method, params);
      if (result.sampleSummary?.campusId === G.state.campus?.id) {
        G.sampleSummary = result.sampleSummary;
        N.episodicSampleCount = result.sampleSummary.campusTotal;
        G.render();
      }
      if (manager.panel.isConnected) G.toast(success(result));
    } catch (err) {
      if (manager.panel.isConnected) G.toast(err.message || '样本操作失败');
    } finally {
      if (manager.panel.isConnected) await loadL2Samples(manager);
    }
  }

  function nativeSetupBody(i) {
    const s = G.state;
    if (i === 0) {
      refreshLiveReminderStatus();
      const remRows = N.offlineReminders.slice(0, 6).map((r) =>
        '<div class="sg-reminder-item"><span>' + G.esc(r.title) + '</span><time>' + formatReminderTime(r.triggerAtIso) + '</time></div>',
      ).join('');
      return G.segment('theme', [['day', '日间'], ['night', '夜间']], s.theme)
        + G.segment('motion', [['full', '完整'], ['calm', '精简'], ['off', '关闭']], s.motion)
        + (G.renderPresentationSettings?.() || '')
        + toggleHtml('haptic', '轻触觉反馈', s.haptic)
        + toggleHtml('sound', '机械微音效', s.sound)
        + toggleHtml('notifications', '本机离线课程与 DDL 提醒', s.notifications)
        + '<div class="sg-native-row">'
        + G.btn('notify', '申请安卓通知权限 →', '', 'secondary')
        + G.btn('open-sys-settings', '系统通知设置 →', '', 'tertiary')
        + '</div>'
        + G.renderLiveReminderSettings(N)
        + '<div class="sg-native-box">'
        + '<div class="sg-native-meta"><span>// OFFLINE REMINDERS · 24H</span><span class="sg-native-badge">' + N.offlineReminders.length + ' 条</span></div>'
        + (remRows || '<div class="muted">未来 24 小时暂无待触发提醒</div>')
        + (N.lastReminderMsg ? '<small class="muted">' + G.esc(N.lastReminderMsg) + '</small>' : '')
        + G.btn('sync-reminders', '刷新并写入系统离线闹钟 →', '', 'secondary')
        + '</div>';
    }

    if (i === 1) {
      const firstMonday = G.scheduleSettings().firstMonday;
      const totalRows = G.courseRows ? G.courseRows().length : 0;
      const activeWeeks = G.weeksWithCourses ? G.weeksWithCourses() : [];
      const weekSummary = activeWeeks.length > 0
        ? '覆盖第 ' + activeWeeks[0].week + (activeWeeks.length > 1 ? '–' + activeWeeks[activeWeeks.length - 1].week : '') + ' 周'
        : '尚未匹配到当前学期周次';
      const allMissing = G.unmappedScheduleBuildings ? G.unmappedScheduleBuildings('all') : [];
      const missingBanner = allMissing.length > 0
        ? '<div class="sg-missing-banner">'
          + '<small>已记住 <b>' + allMissing.length + '</b> 栋未收录上课楼宇：' + G.esc(allMissing.map((m) => m.name).join('、')) + '</small>'
          + G.btn('goto-map-missing', '前往 03 校园地图按需补图 →', '', 'secondary')
          + '</div>'
        : '';
      return '<div class="sg-native-box">'
        + '<div class="sg-native-meta"><span>// SCHEDULE IMPORT</span><span class="sg-native-badge ok">CSV / ICS / TXT / JSON / XLSX</span></div>'
        + '<small class="muted">当前已同步 ' + totalRows + ' 条课程 · ' + G.esc(weekSummary) + ' · 开学首周一：' + G.esc(firstMonday) + '</small>'
        + G.renderScheduleFilePicker(N.scheduleFileLoading)
        + '<textarea id="sg-schedule-paste" placeholder="也可直接粘贴教务课表文本、CSV、ICS 或 WakeUp JSON…">' + G.esc(N.scheduleDraftText || '') + '</textarea>'
        + '<div class="sg-native-row">'
        + G.btn('native-parse-schedule', '本地解析并导入', 'local', 'secondary')
        + G.btn('native-parse-schedule', 'AI 课表解析（02B）', 'ai', 'tertiary')
        + '</div>'
        + (N.lastScheduleMsg ? '<small class="muted">' + G.esc(N.lastScheduleMsg) + '</small>' : '')
        + missingBanner
        + '</div>'
        + G.segment('season', [['summer', '夏令时'], ['winter', '冬令时']], s.season)
        + '<label>节次偏移　' + s.periodShift + ' 分<input data-toggle="shift" type="range" min="-30" max="30" step="5" value="' + s.periodShift + '"></label>'
        + '<label>最小可用空窗　' + s.threshold + ' 分<input data-toggle="threshold" type="range" min="15" max="90" step="5" value="' + s.threshold + '"></label>'
        + G.scheduleEditor();
    }

    if (i === 2) {
      const missingScope = ['today', 'week', 'all'].includes(s.mapScope) ? s.mapScope : 'all';
      const scopeLabel = missingScope === 'today' ? '今日日程' : missingScope === 'week' ? '本周上课' : '整学期';
      const allMissing = G.unmappedScheduleBuildings ? G.unmappedScheduleBuildings('all') : [];
      const missingList = G.unmappedScheduleBuildings ? G.unmappedScheduleBuildings(missingScope) : [];
      const checkedNames = missingList.map((m) => m.name).filter((name) => isMissingSelected(name));
      const missingListHtml = missingList.length > 0
        ? '<div class="sg-missing-list">'
          + missingList.map((m) => {
            const isRoom = G.isLikelyRoomName?.(m.name);
            const checked = isMissingSelected(m.name, isRoom);
            return '<div class="sg-missing-row' + (isRoom ? ' is-room' : '') + (checked ? '' : ' unchecked') + '">'
              + '<button type="button" class="sg-missing-check" data-action="missing-toggle" data-value="' + G.esc(m.name) + '" aria-pressed="' + checked + '">'
              + '<span class="sg-missing-box">' + (checked ? 'OK' : '') + '</span>'
              + '<span class="sg-missing-name">' + G.esc(m.name) + '</span>'
              + '<span class="sg-missing-count">' + m.count + ' 课</span>'
              + '</button>'
              + G.btn('missing-merge', '归并已有楼', m.name, isRoom ? 'secondary sg-merge-primary' : 'text-btn')
              + (isRoom ? '<span class="sg-native-badge warn">疑似楼内教室 · 建议归并</span>' : '')
              + '</div>';
          }).join('')
          + '</div>'
          + G.btn(
            'native-campus-ai-missing',
            checkedNames.length > 0 ? ('AI 仅补全勾选的 ' + checkedNames.length + ' 栋楼宇 →') : '请先勾选要补全的楼宇',
            '',
            'secondary',
          )
          + '<small class="muted">严格白名单模式 · AI 仅添加勾选楼宇并连入主干路网，绝不补全其它无关楼宇</small>'
        : '<div class="sg-missing-empty">'
          + (allMissing.length > 0
            ? 'OK 当前范围（' + scopeLabel + '）上课楼宇已全部收录 · 整学期尚有 ' + allMissing.length + ' 栋待补（可在下方切至「全校」勾选）'
            : 'OK 整学期上课楼宇已全部收录')
          + '</div>';

      const syncReady = N.sync.status === 'synced' || N.sync.status === 'conflict';
      return G.campusFields()
        + '<div class="sg-native-box">'
        + '<div class="sg-native-meta"><span>// 02A MAPPER · 课表按需补图</span><span class="sg-native-badge ' + (allMissing.length > 0 ? 'warn' : 'ok') + '">' + (allMissing.length > 0 ? ('待补 ' + allMissing.length + ' 栋') : '课表全覆盖') + '</span></div>'
        + missingListHtml
        + (N.lastCampusAiMsg ? '<small class="muted">' + G.esc(N.lastCampusAiMsg) + '</small>' : '')
        + '<details class="sg-missing-details"><summary>手动自由文本补充其它建筑（可选）</summary>'
        + '<div class="sg-missing-details-body">'
        + '<input id="sg-campus-ai-prompt" type="text" placeholder="如：补充东门、清真食堂与主干步行路网">'
        + G.btn('native-campus-ai', 'AI 按上述描述增量补全路网 →', '', 'tertiary')
        + '</div></details>'
        + '</div>'
        + '<div class="sg-native-box sg-history-box">'
        + '<div class="sg-native-meta"><span>// CAMPUS V2 HISTORY · 跨端地图撤回</span><span class="sg-native-badge ' + (syncReady ? 'ok' : 'warn') + '">' + (syncReady ? '直连已就绪' : '未连接电脑') + '</span></div>'
        + '<div class="sg-native-row">'
        + G.btn('campus-undo-last', '撤回上一步', '', 'secondary')
        + G.btn('campus-history-open', '最近跨端历史回退 →', '', 'tertiary')
        + '</div>'
        + '<small class="muted">' + (syncReady ? '支持一键回退本校区最近地图/工坊变更并双端即时刷新。' : '配对并连接电脑后支持跨端历史撤回。') + '</small>'
        + '</div>'
        + G.mapEditor();
    }

    if (i === 3) {
      return G.renderSampleMetaBar() + G.mobilityEditor();
    }

    if (i === 4) {
      return G.segment('pressure', [['relaxed', '松弛 50%'], ['balanced', '均衡 65%'], ['sprint', '冲刺 85%']], s.pressure)
        + '<label>午休免打扰时段（24 小时制）</label><div class="row"><input data-toggle="lunch-start" type="time" value="' + s.lunch[0] + '"><input data-toggle="lunch-end" type="time" value="' + s.lunch[1] + '"></div>'
        + '<label>夜间静默时段（24 小时制）</label><div class="row"><input data-toggle="quiet-start" type="time" value="' + s.quiet[0] + '"><input data-toggle="quiet-end" type="time" value="' + s.quiet[1] + '"></div>'
        + '<label>单日连续专注上限　' + s.focusMax + ' 块<input data-toggle="focusMax" type="range" min="2" max="6" value="' + s.focusMax + '"></label>';
    }

    if (i === 5) {
      const samples = G.getSampleSummary?.() || { campusTotal: N.episodicSampleCount, totalCount: N.episodicSampleCount };
      const l3Items = N.l3Memories.map((m) =>
        '<div class="sg-fact-row"><p class="fact"><span>' + G.esc(l3ScopeLabels[m.scope] || m.scope) + '</span> ' + G.esc(m.text) + '</p>'
        + G.btn('l3-delete', '×', m.id, 'remove') + '</div>',
      ).join('') || '<p class="muted">尚无 L3 长期记忆，可手动记录或等待 4 环进化提炼。</p>';

      const proposalsHtml = N.evolutionProposals.map((p, idx) =>
        p.status === 'pending'
          ? '<div class="proposal" data-key="' + G.esc(p.id) + '">'
            + '<small>EVOLUTION PROPOSAL │ 0' + (idx + 1) + ' · ' + G.esc(p.kind) + '</small>'
            + '<b>' + G.esc(p.title) + '</b>'
            + '<p>' + G.esc(p.sourceSummary || '') + '</p>'
            + '<div class="diff">' + G.esc(p.diffPreview || '') + '</div>'
            + '<div class="sg-native-row">'
            + G.btn('native-proposal', '采纳生效', p.id + '|accepted', 'secondary')
            + G.btn('native-proposal', '忽略驳回', p.id + '|rejected', 'text-btn')
            + '</div></div>'
          : '<div class="proposal-done" data-key="' + G.esc(p.id) + '">' + G.esc(p.title) + ' │ ' + (p.status === 'accepted' ? '已采纳生效' : '已驳回') + '</div>',
      ).join('') || '<div class="proposal-done">当前无待审进化提案 · 完成真实出行打卡后点击下方分析生成</div>';

      return '<div class="sg-native-box">'
        + '<div class="sg-native-meta"><span>// OPENAI-COMPATIBLE · SECURESTORE</span><span class="sg-native-badge ' + (N.llm.hasApiKey ? 'ok' : 'warn') + '">' + (N.llm.hasApiKey ? 'KEY 已安全托管' : '未配置 KEY') + '</span></div>'
        + '<label>接口端点<input id="sg-llm-url" type="url" value="' + G.esc(N.llm.baseUrl) + '" placeholder="填入模型服务地址"></label>'
        + '<label>模型名称<input id="sg-llm-model" type="text" value="' + G.esc(N.llm.model) + '" placeholder="' + defaultLlmModel + '"></label>'
        + '<label>API Key（仅写入 Android 系统密钥库）<input id="sg-llm-key" type="password" value="" placeholder="' + (N.llm.hasApiKey ? '已安全托管（留空保持不变）' : '输入 sk-… 密钥') + '"></label>'
        + '<div class="sg-native-row">'
        + G.btn('llm-save', '保存配置', '', 'secondary')
        + G.btn('llm-test', '测试连接', '', 'tertiary')
        + (N.llm.hasApiKey ? G.btn('llm-clear', '清除密钥', '', 'text-btn') : '')
        + '</div>'
        + (N.lastLlmMsg ? '<small class="muted">' + G.esc(N.lastLlmMsg) + '</small>' : '')
        + '</div>'
        + '<div class="memory">'
        + '<div class="eyebrow">// L1 / SESSION</div><p>L1 协商会话 ≤6 轮，退出即清</p>'
        + '<div class="sg-l2-entry"><div class="eyebrow">// L2 / SQLITE EPISODIC</div>'
        + '<p>本校区 L2 情景样本 ' + samples.campusTotal + ' 条（全库 ' + samples.totalCount + ' 条）</p>'
        + G.btn('l2-samples-open', '查看与管理样本 →', '', 'secondary') + '</div>'
        + '<div class="eyebrow">// L3 / ATOMIC FACTS · AUDITOR 0 注入</div>'
        + '<p>配额 ' + N.l3Budget.count + '/' + N.l3Budget.maxCount + ' 条 · ' + N.l3Budget.chars + '/' + N.l3Budget.maxChars + ' 字</p>'
        + l3Items
        + '<div class="sg-native-row" style="margin-top:8px">'
        + '<select id="sg-l3-scope" aria-label="L3 记忆作用域">'
        + Object.entries(l3ScopeLabels).map(([scope, label]) => '<option value="' + scope + '">' + label + '</option>').join('')
        + '</select>'
        + '<input id="sg-l3-text" type="text" maxlength="80" placeholder="新增一条长期原子习惯（同主题覆旧）" style="flex:1;min-width:120px;padding:7px 8px;background:var(--sg-panel);border:1px solid var(--sg-line-strong)">'
        + '</div>'
        + '<div class="sg-native-row" style="margin-top:6px">'
        + G.btn('l3-add', '写入 L3 记忆', '', 'secondary')
        + (N.l3Memories.length ? G.btn('l3-clear', '清空全部 L3', '', 'text-btn') : '')
        + '</div></div>'
        + '<div class="sg-native-box">'
        + '<div class="sg-native-meta"><span>// 4-LOOP EVOLUTION ENGINE</span><span class="sg-native-badge">人工审批制</span></div>'
        + G.btn('run-evolution', '基于 L2 样本生成进化提案 →', '', 'secondary')
        + (N.lastEvolutionMsg ? '<small class="muted">' + G.esc(N.lastEvolutionMsg) + '</small>' : '')
        + '</div>'
        + proposalsHtml;
    }

    const syncClass = N.sync.status === 'synced' ? 'ok' : N.sync.status === 'conflict' ? 'alert' : 'warn';
    return '<div class="memory"><span class="lamp"></span> LOCAL-FIRST SQLITE DATABASE │ 已就绪（v' + G.esc(N.appVersion) + '）</div>'
      + G.btn('export', '导出 / 分享脱敏校园路网 JSON（已剥离宿舍）', '', 'secondary')
      + G.btn('backup', '导出 / 分享完整个人数据 JSON 备份', '', 'secondary')
      + G.btn('restore', '选择 JSON 文件恢复备份', '', 'secondary')
      + G.btn('reset-demo', '恢复默认演示数据', '', 'text-btn')
      + '<div id="backup-preview" class="preview" hidden></div>'
      + '<div class="sg-native-box">'
      + '<div class="sg-native-meta"><span>// PINNED HTTPS SYNC</span><span class="sg-native-badge ' + syncClass + '">' + G.esc(syncStatusLabel(N.sync.status)) + '</span></div>'
      + G.lanSyncControl()
      + (N.sync.error ? '<small class="muted">' + G.esc(N.sync.error) + '</small>' : '')
      + (N.lastSyncMsg ? '<small class="muted">' + G.esc(N.lastSyncMsg) + '</small>' : '')
      + '<div class="sg-native-row">'
      + G.btn('open-pair', N.allowLanSync ? '扫码配对电脑' : '扫码配对电脑（USB）', '', 'secondary')
      + G.btn('lan-pair-manual', N.allowLanSync ? '粘贴配对串' : '粘贴 USB 配对串', '', 'tertiary')
      + G.btn('lan-sync-now', '立即同步', '', 'tertiary')
      + '</div>'
      + '<div class="sg-native-row">'
      + G.btn('sync-undo-last', '撤回上一步', '', 'secondary')
      + G.btn('sync-history-open', '最近跨端历史回退 (20) →', '', 'tertiary')
      + '</div>'
      + (N.sync.conflictCount > 0 ? G.btn('open-conflicts', '处理同步冲突（' + N.sync.conflictCount + ' 项）→', '', 'secondary') : '')
      + (N.sync.status !== 'unpaired' ? G.btn('lan-unpair', '解除配对', '', 'text-btn') : '')
      + '</div>';
  }

  G.views.setup = () => {
    const s = G.state;
    const pendingCount = N.evolutionProposals.filter((p) => p.status === 'pending').length;
    const missingCount = G.unmappedScheduleBuildings ? G.unmappedScheduleBuildings('all').length : 0;
    return G.heading('04 SETUP', '系统设置', '<small>SQLITE LOCAL-FIRST</small>')
      + setupTitles.map((title, i) =>
        G.fold(
          'setup-toggle',
          i,
          s.openSetup === i,
          '<span class="eyebrow">0' + (i + 1) + ' / 07</span><b>' + title + '</b><span class="fold-trail">'
            + (i === 2 && missingCount > 0 ? '<small class="sg-native-badge warn">待补 ' + missingCount + '</small>' : '')
            + (i === 5 && pendingCount > 0 ? '<small class="red-dot">' + String(pendingCount).padStart(2, '0') + '</small>' : '')
            + '</span>',
          nativeSetupBody(i),
          'setup-fold',
        ),
      ).join('');
  };

  function showNativePreview(jsonText) {
    const box = document.querySelector('#backup-preview');
    if (!box) return;
    box.hidden = false;
    box.textContent = jsonText;
  }

  // 7) 绑定所有原生扩展按钮动作
  let scheduleSeq = 0;
  let mapSeq = 0;
  let pendingScheduleImport;
  const currentScheduleRequest = ({ campusId, requestSeq }) =>
    campusId === G.state.campus?.id && requestSeq === scheduleSeq;

  function resetScheduleImport() {
    scheduleSeq += 1;
    if (pendingScheduleImport) G.close();
    N.scheduleFileLoading = '';
  }

  async function previewScheduleImport(method, options = {}) {
    const targetCampusId = G.state.campus.id;
    const requestSeq = ++scheduleSeq;
    const isFile = method !== 'importScheduleText';
    const matchesRequest = () => currentScheduleRequest({ campusId: targetCampusId, requestSeq });
    const scheduleOptions = method === 'reparseScheduleFile' ? {} : {
      termStart: getEffectiveFirstMonday(), periods: getEffectivePeriods(),
    };
    if (pendingScheduleImport) G.close();
    N.scheduleFileLoading = isFile
      ? (options.mode === 'local' || !N.llm.hasApiKey ? '本地正在解析课表文件…' : 'AI 正在解析课表文件…')
      : '';
    if (isFile) G.render();
    try {
      await queueNativeWrite(() => undefined);
      if (!matchesRequest()) return;
      // File selection can stay open while the user browses. The native AI request has its own timeout.
      const preview = await callNative(method, {
        ...options, ...scheduleOptions, targetCampusId, requestSeq, previewOnly: true,
      }, method === 'pickScheduleFile' ? 0 : 120000);
      if (preview.canceled || !currentScheduleRequest(preview)) return;
      if (isFile) {
        if (G.state.page !== 'setup') return;
        pendingScheduleImport = preview;
        G.sheet('课表导入', '课表文件预览', G.renderScheduleFilePreview(preview));
        return;
      }
      if (!preview.courses?.length) {
        if (preview.extractedText) N.scheduleDraftText = preview.extractedText;
        N.lastScheduleMsg = preview.extractedText ? '已读取文件原文，可使用 AI 课表解析。' : '未识别到课程，当前课表保持原样。';
        G.render();
        return G.toast(N.lastScheduleMsg);
      }
      if (!preview.existingCount) return await commitSchedulePreview(preview, 'replace', true);
      pendingScheduleImport = preview;
      G.sheet('课表导入', '选择导入方式',
        '<p>本次解析到 ' + preview.courses.length + ' 门课，当前已有 ' + preview.existingCount + ' 门课。</p>'
        + G.primary('native-confirm-schedule', '合并追加到现有课表', 'merge')
        + G.btn('native-confirm-schedule', '替换整份课表', 'replace', 'secondary')
        + G.btn('close', '取消', '', 'text-btn'));
    } catch (error) {
      if (matchesRequest()) G.toast(error.message || '课表解析失败');
    } finally {
      if (isFile && matchesRequest()) {
        N.scheduleFileLoading = '';
        G.render();
      }
    }
  }

  async function commitSchedulePreview(preview, importMode, requireEmpty = false) {
    if (!currentScheduleRequest(preview)) return;
    try {
      const result = await queueNativeWrite(() => {
        if (!currentScheduleRequest(preview)) return null;
        return callNative('commitScheduleImport', {
          targetCampusId: preview.campusId, requestSeq: preview.requestSeq, importMode, requireEmpty,
        });
      });
      if (!result || !currentScheduleRequest(result)) return;
      if (result.appliedPeriodSchedule && preview.detectedPeriodSchedule) {
        const detected = preview.detectedPeriodSchedule;
        G.state.campus.periodSchedule = { ...G.state.campus.periodSchedule, periods: detected.periods };
        const config = G.scheduleSettings?.();
        if (config) Object.assign(config, { count: detected.periodCount, start: detected.periods[0]?.startTime,
          afternoonStart: detected.afternoonStart, eveningStart: detected.eveningStart,
          customEdited: false, detectedFromSource: true });
      }
      N.scheduleDraftText = '';
      const span = applyImportedCourses(result.courses);
      N.lastScheduleMsg = '课表已保存至 SQLite · 共 ' + result.courses.length + ' 门课' + (span ? ' · ' + span : '');
      G.render();
      G.toast(N.lastScheduleMsg);
    } catch (error) {
      if (currentScheduleRequest(preview)) G.toast(error.message || '课表保存失败');
    }
  }

  async function generateCampusMap(params) {
    const targetCampusId = G.state.campus.id;
    const requestSeq = ++mapSeq;
    const current = (result) => result.campusId === G.state.campus?.id && result.requestSeq === mapSeq;
    const preview = await callNative('generateCampusWithAi', { ...params, targetCampusId, requestSeq }, 120000);
    if (preview.canceled || !current(preview)) return null;
    const result = await callNative('commitCampusMap', { targetCampusId, requestSeq });
    return current(result) ? preview : null;
  }

  Object.assign(G.actions, {
    'sample-detail': async () => {
      try {
        const fresh = await callNative('getSampleSummary');
        if (fresh) {
          G.sampleSummary = fresh;
          N.episodicSampleCount = Number(fresh.campusTotal ?? fresh.totalCount ?? 0);
        }
      } catch {
        // Fall back to cached sample summary
      }
      G.openSampleDetailSheet?.();
    },

    notify: async () => {
      try {
        const res = await callNative('requestNotifications');
        G.state.notifications = Boolean(res.granted);
        if (Array.isArray(res.reminders)) N.offlineReminders = res.reminders;
        const count = res.syncResult?.scheduledCount ?? 0;
        N.lastReminderMsg = res.granted
          ? '已授权系统通知 · 写入 ' + count + ' 条离线提醒'
          : (res.blocked ? '通知权限被永久拒绝，请前往系统设置开启' : '尚未授予系统通知权限');
        G.render();
        G.toast(N.lastReminderMsg);
      } catch (err) {
        G.toast(err.message || '通知权限申请失败');
      }
    },

    'open-sys-settings': async () => {
      await callNative('openSystemSettings').catch(() => undefined);
    },

    'sync-reminders': async () => {
      try {
        const res = await callNative('syncReminders');
        if (Array.isArray(res.reminders)) N.offlineReminders = res.reminders;
        N.lastReminderMsg = res.skippedReason || ('已刷新并写入 ' + (res.scheduledCount ?? 0) + ' 条本机离线提醒');
        G.render();
        G.toast(N.lastReminderMsg);
      } catch (err) {
        G.toast(err.message || '离线提醒刷新失败');
      }
    },


    'native-pick-schedule': () => previewScheduleImport('pickScheduleFile'),
    'native-reparse-schedule': (mode) => {
      const preview = pendingScheduleImport;
      if (!preview?.parserMode || !currentScheduleRequest(preview) || !['ai', 'local'].includes(mode)) return;
      return previewScheduleImport('reparseScheduleFile', { mode });
    },
    'native-parse-schedule': (mode) => {
      const text = document.querySelector('#sg-schedule-paste')?.value?.trim() || N.scheduleDraftText?.trim();
      if (!text) return G.toast('请先粘贴课表内容');
      N.scheduleDraftText = text;
      G.toast(mode === 'ai' ? 'AI 课表解析中…' : '本机解析课表中…');
      return previewScheduleImport('importScheduleText', { text, mode });
    },

    'native-confirm-schedule': (mode) => {
      const preview = pendingScheduleImport;
      G.close();
      if (preview && (mode === 'merge' || mode === 'replace')) return commitSchedulePreview(preview, mode, Boolean(preview.parserMode && !preview.existingCount));
    },

    'goto-map-missing': () => {
      G.state.openSetup = 2;
      G.state.mapScope = 'all';
      G.state.missingScope = 'all';
      G.render();
      const openFold = document.querySelector('#screen .setup-fold.is-open');
      openFold?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    },

    'missing-scope': (v) => {
      const scope = ['today', 'week', 'all'].includes(v) ? v : 'week';
      G.state.missingScope = scope;
      G.state.mapScope = scope;
      G.render();
    },

    'missing-toggle': (name) => {
      if (!name) return;
      const isRoom = G.isLikelyRoomName?.(name);
      if (isRoom) N.includedRoomMissing[name] = !isMissingSelected(name, true);
      else N.excludedMissing[name] = isMissingSelected(name, false);
      G.render();
    },

    'missing-merge': (name) => {
      if (!name) return;
      const nodes = G.state.campus?.nodes || [];
      const listHtml = '<p class="muted">将「<b>' + G.esc(name) + '</b>」归并到已有建筑作为别名后，不会新建重复建筑，所有相关课程会自动绑定该楼宇坐标：</p>'
        + '<div class="sg-merge-list">'
        + nodes.map((n) =>
          '<button type="button" class="secondary" data-action="missing-merge-apply" data-value="' + G.esc(n.id + '|' + name) + '">'
          + '<span>' + G.esc(n.name) + '</span><small>' + G.esc(n.code || n.kind) + '</small>'
          + '</button>',
        ).join('')
        + '</div>';
      G.sheet('ALIAS MERGE', '归并「' + G.esc(name) + '」', listHtml);
    },

    'missing-merge-apply': async (val) => {
      const str = String(val || '');
      const sep = str.indexOf('|');
      if (sep <= 0) return;
      const nodeId = str.slice(0, sep);
      const name = str.slice(sep + 1).trim();
      const target = (G.state.campus?.nodes || []).find((n) => n.id === nodeId);
      if (!target || !name) return;
      target.aliases = Array.isArray(target.aliases) ? target.aliases : [];
      const key = G.normPlaceKey(name);
      if (!target.aliases.some(alias => G.normPlaceKey(alias) === key)) target.aliases.push(name);
      clearMissingSelection(name);
      let rebound = 0;
      for (const course of G.courseRows()) {
        if (G.isOnlineCourse(course) || G.node(course.nodeId)
          || G.normPlaceKey(G.coursePlaceBuilding(course)) !== key) continue;
        course.nodeId = target.id;
        course.place = target.name;
        course.room = G.roomWithinBuilding(course.room, target.name) || name;
        rebound++;
      }
      const bound = G.rebindCourseNodes ? G.rebindCourseNodes() : 0;
      G.close();
      const result = await G.onCampusNodeMerged({ sourceName: name, targetName: target.name, reboundEvents: [] });
      if (result.saved) G.toast('已将「' + name + '」归并至 ' + target.name + '（重绑 ' + (rebound + bound) + ' 门课）'
        + (result.memoryError ? ' · L3 记忆保存失败：' + result.memoryError : ''));
    },

    'native-campus-ai-missing': async () => {
      if (N.busy.campusAi) return;
      const scope = ['today', 'week', 'all'].includes(G.state.mapScope) ? G.state.mapScope : 'all';
      const missingList = G.unmappedScheduleBuildings ? G.unmappedScheduleBuildings(scope) : [];
      const checkedNames = missingList.map((m) => m.name).filter((name) => isMissingSelected(name));
      if (checkedNames.length === 0) {
        return G.toast('请先勾选至少 1 栋待补楼宇');
      }
      N.busy.campusAi = true;
      G.toast('02A MAPPER 白名单补图中（仅补 ' + checkedNames.length + ' 栋）…');
      try {
        const res = await generateCampusMap({
          schoolName: G.state.campus.school + ' ' + G.state.campus.name,
          whitelistBuildings: checkedNames,
        });
        if (!res) return;
        if (res.campus) {
          const converted = convertNativeCampusToV4(res.campus, G.state.campus);
          G.state.campus = converted.campus;
        }
        const bound = G.rebindCourseNodes ? G.rebindCourseNodes() : 0;
        for (const name of checkedNames) clearMissingSelection(name);
        G.syncCoursesToNative?.();
        G.persist?.();
        const addedNames = Array.isArray(res.addedNodeNames) && res.addedNodeNames.length
          ? '（' + res.addedNodeNames.join('、') + '）'
          : '';
        N.lastCampusAiMsg = '严格白名单补图完成：新增 ' + (res.addedNodes ?? 0) + ' 栋' + addedNames
          + ' / ' + (res.addedEdges ?? 0) + ' 条路段 · 自动重绑 ' + bound + ' 门课';
        G.render();
        G.toast(N.lastCampusAiMsg);
      } catch (err) {
        N.lastCampusAiMsg = err.message || 'AI 白名单补图失败（请检查 API Key）';
        G.render();
        G.toast(N.lastCampusAiMsg);
      } finally {
        N.busy.campusAi = false;
      }
    },

    'native-campus-ai': async () => {
      if (N.busy.campusAi) return;
      const input = document.querySelector('#sg-campus-ai-prompt');
      const promptText = input?.value?.trim() || '';
      N.busy.campusAi = true;
      G.toast('02A MAPPER 正在生成校园路网…');
      try {
        const res = await generateCampusMap({
          schoolName: G.state.campus.school + ' ' + G.state.campus.name,
          promptText,
        });
        if (!res) return;
        if (res.campus) {
          const converted = convertNativeCampusToV4(res.campus, G.state.campus);
          G.state.campus = converted.campus;
        }
        const bound = G.rebindCourseNodes ? G.rebindCourseNodes() : 0;
        G.syncCoursesToNative?.();
        G.persist?.();
        N.lastCampusAiMsg = (res.summary || '路网已更新') + '（新增 ' + res.addedNodes + ' 栋建筑 / ' + res.addedEdges + ' 条路段' + (bound ? ' · 重绑 ' + bound + ' 门课' : '') + '）';
        G.render();
        G.toast(N.lastCampusAiMsg);
      } catch (err) {
        N.lastCampusAiMsg = err.message || 'AI 校园建图失败（请检查 API Key）';
        G.render();
        G.toast(N.lastCampusAiMsg);
      } finally {
        N.busy.campusAi = false;
      }
    },

    'llm-save': async () => {
      const baseUrl = document.querySelector('#sg-llm-url')?.value?.trim() || '';
      const model = document.querySelector('#sg-llm-model')?.value?.trim() || '';
      const apiKey = document.querySelector('#sg-llm-key')?.value?.trim() || '';
      try {
        const res = await callNative('saveLlmConfig', {
          baseUrl,
          model,
          ...(apiKey ? { apiKey } : {}),
        });
        if (res.llm) N.llm = res.llm;
        const keyInput = document.querySelector('#sg-llm-key');
        if (keyInput) keyInput.value = '';
        N.lastLlmMsg = '配置已写入 Android SecureStore 密钥库';
        G.render();
        G.toast(N.lastLlmMsg);
      } catch (err) {
        N.lastLlmMsg = err.message || '保存配置失败';
        G.render();
        G.toast(N.lastLlmMsg);
      }
    },

    'llm-test': async () => {
      N.lastLlmMsg = '正在探测模型连通性…';
      G.render();
      try {
        const res = await callNative('testLlmConnection');
        N.lastLlmMsg = (res.ok ? 'OK ' : 'ERR ') + res.message + ' · ' + res.model + ' · ' + res.latencyMs + 'ms';
        G.render();
        G.toast(N.lastLlmMsg);
      } catch (err) {
        N.lastLlmMsg = err.message || '模型连接测试失败';
        G.render();
        G.toast(N.lastLlmMsg);
      }
    },

    'llm-clear': async () => {
      try {
        const res = await callNative('clearLlmKey');
        if (res.llm) N.llm = res.llm;
        N.lastLlmMsg = '已从系统密钥库清除 API Key';
        G.render();
        G.toast(N.lastLlmMsg);
      } catch (err) {
        G.toast(err.message || '清除密钥失败');
      }
    },

    'l2-samples-open': () => {
      const campusId = G.state.campus?.id;
      if (!campusId) return G.toast('请先选择校区');
      G.sheet('L2 / EPISODIC', 'L2 情景样本管理', '<div class="sg-l2-manager"></div>');
      const panel = document.querySelector('#overlay .sg-l2-manager');
      l2Manager = { panel, campusId, scope: 'campus', filter: 'all', rows: [] };
      return loadL2Samples(l2Manager);
    },
    'l2-samples-scope': (scope) => {
      const manager = l2Manager;
      if (!manager?.panel.isConnected || manager.busy || !Object.hasOwn(l2Scopes, scope) || scope === manager.scope) return;
      manager.scope = scope;
      manager.rows = [];
      return loadL2Samples(manager);
    },
    'l2-samples-filter': (filter) => {
      const manager = l2Manager;
      if (!manager?.panel.isConnected || manager.busy || !Object.hasOwn(l2Filters, filter)) return;
      manager.filter = filter;
      renderL2Samples(manager);
    },
    'l2-samples-retry': () => {
      if (l2Manager?.panel.isConnected && !l2Manager.busy) return loadL2Samples(l2Manager);
    },
    'l2-sample-delete': (id) => {
      if (!l2Manager?.rows.some((row) => row.id === id)) return;
      return mutateL2Samples('deleteEpisodicSample', { id }, ({ deleted }) => deleted ? '已删除该条样本' : '该样本已不存在');
    },
    'l2-samples-clear': () => {
      if (!l2Manager?.rows.some(isExcludedSample)) return;
      return mutateL2Samples('clearEpisodicSamples', { ...l2ScopeParams(l2Manager), onlyExcluded: true },
        ({ deletedCount }) => '已清理 ' + deletedCount + ' 条突发与离群样本');
    },

    'l3-add': async () => {
      const scope = document.querySelector('#sg-l3-scope')?.value || 'PLANNER';
      const input = document.querySelector('#sg-l3-text');
      const text = input?.value?.trim() || '';
      if (!text) return G.toast('请输入长期记忆内容');
      try {
        const res = await callNative('upsertL3Memory', {
          scope,
          topicKey: 'user_' + text.slice(0, 12),
          text,
        });
        N.l3Memories = res.l3Memories || [];
        N.l3Budget = res.l3Budget || N.l3Budget;
        if (input) input.value = '';
        G.render();
        G.toast('L3 记忆已写入（' + N.l3Budget.count + '/15 条 · ' + N.l3Budget.chars + '/350 字）');
      } catch (err) {
        G.toast(err.message || '写入 L3 记忆失败');
      }
    },

    'l3-delete': async (id) => {
      try {
        const res = await callNative('removeL3Memory', { id });
        N.l3Memories = res.l3Memories || [];
        N.l3Budget = res.l3Budget || N.l3Budget;
        G.render();
        G.toast('已删除该条 L3 记忆');
      } catch (err) {
        G.toast(err.message || '删除失败');
      }
    },

    'l3-clear': async () => {
      try {
        const res = await callNative('clearL3Memories');
        N.l3Memories = [];
        N.l3Budget = res.l3Budget || { count: 0, maxCount: 15, chars: 0, maxChars: 350 };
        G.render();
        G.toast('已清空全部 L3 原子记忆');
      } catch (err) {
        G.toast(err.message || '清空失败');
      }
    },

    'run-evolution': async () => {
      try {
        const res = await callNative('runEvolutionAnalysis');
        N.evolutionProposals = res.evolutionProposals || [];
        N.episodicSampleCount = res.episodicSampleCount ?? N.episodicSampleCount;
        updateRedDot();
        N.lastEvolutionMsg = res.createdCount > 0
          ? '已基于 L2 去极值样本新生成 ' + res.createdCount + ' 条进化提案'
          : '样本尚不足（每环需 ≥3 条非突发、非离群有效样本）或无新增提案';
        G.render();
        G.toast(N.lastEvolutionMsg);
      } catch (err) {
        G.toast(err.message || '进化分析失败');
      }
    },

    'native-proposal': async (val) => {
      const [id, decision] = String(val).split('|');
      try {
        const res = await callNative('resolveProposal', { id, decision });
        N.evolutionProposals = res.evolutionProposals || [];
        if (Array.isArray(res.l3Memories)) N.l3Memories = res.l3Memories;
        if (res.l3Budget) N.l3Budget = res.l3Budget;
        if (Array.isArray(res.mobilityProfiles) && res.mobilityProfiles.length) {
          G.state.modes = res.mobilityProfiles.map((m) => ({
            id: m.id,
            name: m.name,
            short: m.short,
            speedKmh: m.speedKmh,
            overheadMin: m.overheadMin,
            stairs: m.allowStairs !== false,
            builtin: Boolean(m.builtin),
          }));
        }
        updateRedDot();
        G.render();
        G.toast(decision === 'accepted' ? '进化提案已采纳并写入真值库' : '进化提案已驳回');
      } catch (err) {
        G.toast(err.message || '提案处理失败');
      }
    },

    export: async () => {
      try {
        const res = await callNative('exportCampusShare', { share: true });
        showNativePreview(res.json);
        G.toast('脱敏校园路网已生成（宿舍节点已自动剔除）');
      } catch (err) {
        G.toast(err.message || '脱敏路网导出失败');
      }
    },

    backup: async () => {
      try {
        const res = await callNative('exportPersonalBackup', { share: true });
        showNativePreview(res.json);
        G.toast('完整个人数据备份已生成');
      } catch (err) {
        G.toast(err.message || '数据备份失败');
      }
    },

    restore: async () => {
      try {
        const res = await runScheduleWrite('pickAndRestoreBackup', {}, null);
        if (res.canceled) return;
        G.state.openSetup = 6;
        G.state.page = 'setup';
        G.render();
        G.toast('JSON 备份已恢复并同步至 SQLite');
      } catch (err) {
        G.toast(err.message || '恢复备份失败');
      }
    },

    'reset-demo': async () => {
      try {
        await callNative('resetLocalDemo');
        try { localStorage.removeItem('slotgrid-preview'); } catch { /* ignore */ }
        location.reload();
      } catch (err) {
        G.toast(err.message || '重置失败');
      }
    },

    'open-pair': async () => {
      await callNative('openNativeRoute', { route: 'pair' }).catch(() => undefined);
    },

    'lan-pair-manual': () => {
      const content = '<div class="sg-native-box">'
        + '<label>电脑端配对串<textarea id="sg-pair-payload" rows="5" spellcheck="false" placeholder="{&quot;base_url&quot;:&quot;https://127.0.0.1:8765&quot;,&quot;code&quot;:&quot;...&quot;,&quot;fingerprint_sha256&quot;:&quot;...&quot;}"></textarea></label>'
        + '<small class="muted">' + (N.allowLanSync ? '使用 USB 隧道或带 SHA-256 证书指纹的私有局域网 HTTPS 配对串。' : '仅限 USB 数据线隧道直连（127.0.0.1）。请在电脑端启动 adb reverse 后粘贴配对串。') + '</small>'
        + '<div class="sg-native-row">' + G.btn('lan-pair-manual-submit', '确认配对', '', 'secondary') + '</div>'
        + '</div>';
      G.sheet('LOCAL HTTPS PAIRING', '粘贴配对串直连', content);
    },

    'lan-pair-manual-submit': async () => {
      const payloadText = document.querySelector('#sg-pair-payload')?.value?.trim();
      if (!payloadText) return G.toast('请先粘贴电脑端的配对串。');
      try {
        await callNative('pairLanPayload', { payloadText, deviceName: '我的手机' }, 120000);
        await callNative('syncLanNow');
        N.lastSyncMsg = '配对成功，已通过加密连接同步。';
        G.close();
        G.render();
        G.toast(N.lastSyncMsg);
      } catch (error) {
        G.toast(error.message || '配对未完成，请检查地址和连接。');
      }
    },

    'open-conflicts': async () => {
      await callNative('openNativeRoute', { route: 'conflicts' }).catch(() => undefined);
    },

    'lan-sync-now': async () => {
      try {
        const res = await callNative('syncLanNow');
        N.sync = res;
        N.lastSyncMsg = '直连状态：' + syncStatusLabel(res.status);
        G.render();
        G.toast(N.lastSyncMsg);
      } catch (err) {
        N.lastSyncMsg = err.message || '同步失败';
        G.render();
        G.toast(N.lastSyncMsg);
      }
    },

    'lan-unpair': async () => {
      try {
        const res = await callNative('unpairLan');
        N.sync = res;
        N.lastSyncMsg = '已解除配对';
        G.render();
        G.toast(N.lastSyncMsg);
      } catch (err) {
        G.toast(err.message || '解除配对失败');
      }
    },

    'campus-undo-last': () => undoLatestHistory({
      entityType: 'campus_v2',
      entityId: G.state.campus?.id || '',
      label: '校园地图',
    }),

    'campus-history-open': () => openHistoryDrawer({
      eyebrow: 'CAMPUS V2 // CROSS-DEVICE UNDO',
      title: '校园地图跨端历史回退',
      entityType: 'campus_v2',
      entityId: G.state.campus?.id || '',
    }),

    'sync-undo-last': () => undoLatestHistory({ label: '跨端变更' }),

    'sync-history-open': () => openHistoryDrawer({
      eyebrow: 'SYNC HISTORY // LAST 20',
      title: '最近 20 步跨端历史回退',
    }),

    'history-refresh': () => {
      if (historyManager?.panel.isConnected && !historyManager.busy) return loadSyncHistory(historyManager);
    },

    'history-rollback': async (historyId) => {
      const id = String(historyId || '').trim();
      if (!id) return;
      if (historyManager?.busy) return;
      if (historyManager) {
        historyManager.busy = true;
        renderSyncHistory(historyManager);
      }
      try {
        const res = await callNative('rollbackSyncHistoryV2', { historyId: id });
        if (res?.sync) N.sync = res.sync;
        N.lastSyncMsg = '已回退历史变更 · 修订 ' + String(res?.revision ?? '—');
        G.render();
        G.toast(N.lastSyncMsg);
        if (historyManager?.panel.isConnected) await loadSyncHistory(historyManager);
      } catch (err) {
        if (historyManager) historyManager.busy = false;
        if (historyManager?.panel.isConnected) renderSyncHistory(historyManager);
        G.toast(err.message || '历史回退失败');
      }
    },
  });

  const historyEntityLabels = {
    campus_v2: '校园地图',
    course_catalog: '课表',
    day_override: '调课覆盖',
    rest_rules: '休息保护',
    unified_event: '待办事件',
    scheduled_block: '排程块',
    habit_rule: '习惯规则',
    habit_instance: '习惯打卡',
    episodic_sample: 'L2 样本',
    l3_memory: 'L3 记忆',
  };

  let historyManager = null;

  function formatHistoryTime(iso) {
    if (typeof iso !== 'string' || !iso) return '—';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return iso.slice(5, 16).replace('T', ' ');
    return String(d.getMonth() + 1).padStart(2, '0') + '-'
      + String(d.getDate()).padStart(2, '0') + ' '
      + String(d.getHours()).padStart(2, '0') + ':'
      + String(d.getMinutes()).padStart(2, '0');
  }

  function renderSyncHistory(manager) {
    if (!manager.panel.isConnected) return;
    const { items, busy, error } = manager;
    const disabled = busy ? ' disabled' : '';
    const rowsHtml = items.length
      ? '<ul class="sg-history-list">' + items.map((item) => {
        const entityLabel = historyEntityLabels[item.entityType] || item.entityType;
        const actor = item.actorDeviceId ? String(item.actorDeviceId).slice(0, 12) : '桌面端';
        const revLabel = 'r' + String(item.prevRevision ?? 0) + '→r' + String(item.newRevision ?? 0);
        const canRollback = item.canRollback !== false;
        return '<li class="sg-history-row">'
          + '<div class="sg-history-detail">'
          + '<div class="sg-history-meta">'
          + '<span class="sg-native-badge">' + G.esc(entityLabel) + '</span>'
          + '<code>' + G.esc(revLabel) + '</code>'
          + '<time>' + G.esc(formatHistoryTime(item.createdAt)) + '</time>'
          + '</div>'
          + '<div class="sg-history-summary">' + G.esc(item.summary || item.action || item.entityId) + '</div>'
          + '<small class="muted">来源：' + G.esc(actor) + ' · #' + G.esc(String(item.seq ?? '')) + '</small>'
          + '</div>'
          + (canRollback
            ? '<button type="button" class="secondary" data-action="history-rollback" data-value="' + G.esc(item.historyId) + '"' + disabled + '>回退</button>'
            : '<span class="sg-native-badge">已归档</span>')
          + '</li>';
      }).join('') + '</ul>'
      : '';
    const status = error ? G.esc(error) : busy ? '正在同步历史记录…' : items.length ? '共 ' + items.length + ' 条可追溯变更' : '暂无可回退的跨端历史记录';
    manager.panel.innerHTML = '<div class="sg-history-head">'
      + '<small class="muted" role="status">' + status + '</small>'
      + '<button type="button" class="tertiary" data-action="history-refresh"' + disabled + '>刷新</button>'
      + '</div>'
      + rowsHtml;
  }

  async function loadSyncHistory(manager) {
    manager.busy = true;
    manager.error = '';
    renderSyncHistory(manager);
    try {
      const res = await callNative('listSyncHistoryV2', {
        limit: 20,
        ...(manager.entityType ? { entityType: manager.entityType } : {}),
        ...(manager.entityId ? { entityId: manager.entityId } : {}),
      });
      manager.items = Array.isArray(res?.items) ? res.items : [];
    } catch (err) {
      manager.items = [];
      manager.error = err.message || '读取跨端历史失败';
    } finally {
      manager.busy = false;
      renderSyncHistory(manager);
    }
  }

  function openHistoryDrawer({ eyebrow, title, entityType, entityId }) {
    G.sheet(eyebrow, title, '<div class="sg-history-manager"></div>');
    const panel = document.querySelector('#overlay .sg-history-manager');
    if (!panel) return;
    historyManager = { panel, entityType: entityType || '', entityId: entityId || '', items: [], busy: false, error: '' };
    return loadSyncHistory(historyManager);
  }

  async function undoLatestHistory({ entityType, entityId, label }) {
    try {
      const list = await callNative('listSyncHistoryV2', {
        limit: 10,
        ...(entityType ? { entityType } : {}),
        ...(entityId ? { entityId } : {}),
      });
      const items = Array.isArray(list?.items) ? list.items : [];
      const target = items.find((item) => item && item.canRollback !== false && item.historyId);
      if (!target) {
        G.toast('暂无可撤回的' + (label || '跨端') + '记录');
        return;
      }
      const res = await callNative('rollbackSyncHistoryV2', { historyId: target.historyId });
      if (res?.sync) N.sync = res.sync;
      N.lastSyncMsg = '已撤回：' + (target.summary || label || '上一步变更');
      G.render();
      G.toast(N.lastSyncMsg);
    } catch (err) {
      G.toast(err.message || '撤回失败');
    }
  }

  // 立即拉取 SQLite 全量初始态
  void callNative('bootstrap').then(hydrateFromBootstrap).catch(() => {
    G.render();
  });
})();
