import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { DEFAULT_CAMPUS_PROFILES_V2 } from '../domain/campus-v2.ts';
import { DEFAULT_MOBILITY_PROFILES } from '../domain/contracts.ts';
import {
  dispatchSlotgridBridgeCall,
  mergeCampusSnapshotIntoExisting,
  mergeMappedGraphIntoCampusV2,
  normalizeSnapshotCampusEdge,
  parseBridgeRequest,
  sanitizeLlmStatus,
  serializeBridgeState,
} from './slotgrid-bridge.ts';

test('snapshot edges preserve measured minutes, bike estimates, stairs, and manual lock', () => {
  const webEdge = { id: 'e1', from: 'a', to: 'b', walkMin: 3.5, bikeMin: 1.2, attr: 'stairs', manualWalk: true, label: '路段' };
  assert.deepEqual(normalizeSnapshotCampusEdge(webEdge), webEdge);
  assert.deepEqual(normalizeSnapshotCampusEdge({ ...webEdge, manualWalk: false }).manualWalk, false);
});

test('sanitizeLlmStatus strips apiKey and preserves only non-sensitive metadata', () => {
  const status = sanitizeLlmStatus({
    baseUrl: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-chat',
    hasApiKey: true,
    apiKey: 'sk-super-secret-value',
  });
  assert.deepEqual(status, {
    baseUrl: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-chat',
    hasApiKey: true,
  });
  assert.equal('apiKey' in status, false);
  assert.equal(sanitizeLlmStatus(null).model, 'deepseek-flash');
  assert.equal(sanitizeLlmStatus({ model: '  ' }).model, 'deepseek-flash');
});

test('serializeBridgeState computes L3 budget and strips raw secrets', () => {
  const payload = serializeBridgeState({
    appVersion: '2.0.1',
    platform: 'android',
    safeArea: { top: 34.4, bottom: 20.6 },
    prefs: {
      theme: 'day',
      motion: 'full',
      haptic: true,
      sound: false,
      notifications: true,
      mapView: '2.5d',
      season: 'summer',
      periodShiftMin: 0,
      minGapThresholdMin: 25,
      guideDismissed: false,
      activeCampusId: 'jlu_south',
      activeMobilityId: 'walk',
    },
    restRules: {
      pressure: 'balanced',
      lunchStart: '12:00',
      lunchEnd: '13:15',
      quietStart: '23:00',
      quietEnd: '06:30',
      maxConsecutiveBlocks: 3,
    },
    campuses: DEFAULT_CAMPUS_PROFILES_V2,
    mobilityProfiles: [...DEFAULT_MOBILITY_PROFILES],
    courseCatalog: [],
    dayOverrides: [],
    events: [],
    scheduledBlocks: [],
    l3Memories: [
      { id: 'm1', scope: 'PLANNER', topicKey: 'lunch', text: '午休时段保留', updatedAt: '2026-12-08T10:00:00.000Z' },
    ],
    evolutionProposals: [],
    episodicSampleCount: 5,
    customPhrases: [],
    offlineReminders: [],
    llm: {
      baseUrl: 'https://api.example.test/v1/chat/completions',
      model: 'demo-model',
      hasApiKey: true,
      apiKey: 'sk-must-not-leak',
    },
    sync: { status: 'unpaired', error: null, conflictCount: 0 },
    uiSnapshot: null,
  });

  assert.deepEqual(payload.safeArea, { top: 34, bottom: 21 });
  assert.equal(payload.l3Budget.count, 1);
  assert.equal(payload.l3Budget.maxCount, 15);
  assert.equal(payload.l3Budget.chars, 6);
  assert.equal(payload.l3Budget.maxChars, 350);
  assert.equal('apiKey' in payload.llm, false);
  assert.equal(payload.llm.hasApiKey, true);
});

test('parseBridgeRequest rejects malformed messages and unknown methods', () => {
  assert.equal(parseBridgeRequest('not-json'), null);
  assert.equal(parseBridgeRequest(JSON.stringify({ kind: 'event', id: '1', method: 'bootstrap' })), null);
  assert.equal(parseBridgeRequest(JSON.stringify({ kind: 'rpc', id: '1', method: 'dropTable' })), null);
  const valid = parseBridgeRequest(JSON.stringify({ kind: 'rpc', id: 'req-1', method: 'bootstrap', params: { ok: 1 } }));
  assert.deepEqual(valid, { kind: 'rpc', id: 'req-1', method: 'bootstrap', params: { ok: 1 } });
  const saveCatalog = parseBridgeRequest(JSON.stringify({ kind: 'rpc', id: 'req-2', method: 'saveCourseCatalog', params: { courses: [] } }));
  assert.deepEqual(saveCatalog, { kind: 'rpc', id: 'req-2', method: 'saveCourseCatalog', params: { courses: [] } });
});

test('parseBridgeRequest allows local and AI period schedule recognition', () => {
  for (const mode of ['local', 'ai']) {
    const request = { kind: 'rpc', id: `period-${mode}`, method: 'parsePeriodScheduleText', params: { text: '第一节 8:00-8:45', mode } };
    assert.deepEqual(parseBridgeRequest(JSON.stringify(request)), request);
  }
});

test('parseBridgeRequest allows reparsing a cached schedule file', () => {
  const request = { kind: 'rpc', id: 'schedule-reparse', method: 'reparseScheduleFile',
    params: { targetCampusId: 'jlu_south', requestSeq: 2, mode: 'local' } };
  assert.deepEqual(parseBridgeRequest(JSON.stringify(request)), request);
});

test('dispatchSlotgridBridgeCall routes calls and catches thrown errors cleanly', async () => {
  const okResp = await dispatchSlotgridBridgeCall(
    JSON.stringify({ kind: 'rpc', id: 'r1', method: 'syncReminders', params: {} }),
    { syncReminders: async () => ({ scheduledCount: 3 }) },
  );
  assert.deepEqual(okResp, { kind: 'rpc-result', id: 'r1', ok: true, data: { scheduledCount: 3 } });

  const errResp = await dispatchSlotgridBridgeCall(
    JSON.stringify({ kind: 'rpc', id: 'r2', method: 'testLlmConnection', params: {} }),
    {
      testLlmConnection: async () => {
        throw new Error('请先配置 API Key');
      },
    },
  );
  assert.deepEqual(errResp, { kind: 'rpc-result', id: 'r2', ok: false, error: '请先配置 API Key' });
});

test('mergeMappedGraphIntoCampusV2 adds unique AI-generated buildings and edges', () => {
  const base = DEFAULT_CAMPUS_PROFILES_V2[0];
  const result = mergeMappedGraphIntoCampusV2(base, {
    places: [
      { name: '李四光教学楼', kind: 'teaching', aliases: ['四光'] },
      { name: '计算机楼', kind: 'teaching', aliases: ['王湘浩楼'] },
      { name: '清真食堂', kind: 'food', aliases: ['湖畔餐厅'] },
    ],
    edges: [
      { from: '计算机楼', to: '清真食堂', walkMinutes: 6 },
    ],
    summary: '已补充计算机楼与清真食堂',
  });

  assert.equal(result.addedNodes, 2);
  assert.equal(result.addedEdges, 1);
  assert.equal(result.campus.nodes.length, base.nodes.length + 2);
  assert.ok(result.campus.nodes.some((node) => node.name === '计算机楼' && node.kind === 'teaching'));
  assert.ok(result.campus.nodes.some((node) => node.name === '清真食堂' && node.kind === 'canteen'));
});

test('mergeMappedGraphIntoCampusV2 enforces strictWhitelist: blocks extras, preserves aliases and fills omitted targets', () => {
  const base = DEFAULT_CAMPUS_PROFILES_V2[0];
  const result = mergeMappedGraphIntoCampusV2(
    base,
    {
      places: [
        { name: '前卫南区敬信教学楼', kind: 'teaching', aliases: ['敬信楼'] },
        { name: '计算机楼', kind: 'teaching', aliases: ['王湘浩楼'] },
        { name: '清真食堂', kind: 'food', aliases: [] },
      ],
      edges: [
        { from: '前卫南区敬信教学楼', to: '李四光教学楼', walkMinutes: 5 },
        { from: '计算机楼', to: '清真食堂', walkMinutes: 6 },
      ],
      summary: 'AI attempted to add extra buildings',
    },
    { strictWhitelist: ['敬信教学楼', '体育场'] },
  );

  assert.equal(result.addedNodes, 2);
  assert.equal(result.campus.nodes.length, base.nodes.length + 2);
  assert.equal(result.campus.nodes.some((n) => n.name === '计算机楼'), false);
  assert.equal(result.campus.nodes.some((n) => n.name === '清真食堂'), false);

  const jingxin = result.campus.nodes.find((n) => n.name.includes('敬信教学楼'));
  assert.ok(jingxin);
  assert.ok(jingxin.aliases.includes('敬信教学楼'));

  const stadium = result.campus.nodes.find((n) => n.name === '体育场');
  assert.ok(stadium);
  assert.ok(result.campus.edges.some((e) => e.from === stadium.id || e.to === stadium.id));
});

test('parseBridgeRequest accepts all v2.0.9 transactional CRUD & preview/undo RPC methods', () => {
  const methods = [
    'createCampus',
    'selectCampus',
    'deleteCampus',
    'upsertMobilityProfile',
    'deleteMobilityProfile',
    'selectMobilityProfile',
    'upsertEvent',
    'deleteEvent',
    'commitAutoSchedule',
    'undoScheduleOp',
    'reviewSchedule',
    'syncDateBlocks',
    'getSampleSummary',
  ];
  for (const method of methods) {
    const parsed = parseBridgeRequest(JSON.stringify({ kind: 'rpc', id: `req-${method}`, method, params: {} }));
    assert.deepEqual(parsed, { kind: 'rpc', id: `req-${method}`, method, params: {} });
  }
});

test('parseBridgeRequest allows atomic focus completion RPC and rejects unknown RPCs', () => {
  const request = { kind: 'rpc', id: 'focus-1', method: 'completeFocusSession', params: { eventId: 'evt-1' } };
  assert.deepEqual(parseBridgeRequest(JSON.stringify(request)), request);
  assert.equal(parseBridgeRequest(JSON.stringify({ ...request, method: 'inventedFocusMethod' })), null);
});

test('parseBridgeRequest accepts preset edit, deletion, listing, and restore RPCs', () => {
  for (const method of ['listPresetPhrases', 'savePresetPhrase', 'deletePresetPhrase', 'setPresetPhraseDeleted', 'restoreDefaultPhrases']) {
    const request = { kind: 'rpc', id: `preset-${method}`, method, params: { kind: 'lazy' } };
    assert.deepEqual(parseBridgeRequest(JSON.stringify(request)), request);
  }
});

test('serializeBridgeState preserves eventsInitialized, lastUndoEntry, and sampleSummary', () => {
  const sampleSummary = {
    campusId: 'jlu_south',
    campusTotal: 4,
    campusValid: 3,
    totalCount: 9,
    excludedIncidents: 1,
    excludedOutliers: 0,
    byKind: { travel: 2, handle: 1, queue: 0, negotiate: 1 },
    recent: [],
  };
  const lastUndoEntry = {
    opId: 'undo-1',
    date: '2026-12-08',
    label: 'AI 排程 · 2026-12-08（2 块）',
    beforeBlocks: [],
    afterBlockIds: ['b1', 'b2'],
    createdAt: '2026-12-08T10:00:00.000Z',
    undone: false,
  };
  const payload = serializeBridgeState({
    appVersion: '2.1.0',
    platform: 'android',
    safeArea: { top: 0, bottom: 0 },
    prefs: {
      theme: 'day',
      motion: 'full',
      haptic: true,
      sound: false,
      notifications: true,
      mapView: '2.5d',
      season: 'summer',
      periodShiftMin: 0,
      minGapThresholdMin: 25,
      guideDismissed: false,
      activeCampusId: 'jlu_south',
      activeMobilityId: 'walk',
    },
    restRules: {
      pressure: 'balanced',
      lunchStart: '12:00',
      lunchEnd: '13:15',
      quietStart: '23:00',
      quietEnd: '06:30',
      maxConsecutiveBlocks: 3,
    },
    campuses: DEFAULT_CAMPUS_PROFILES_V2,
    mobilityProfiles: [...DEFAULT_MOBILITY_PROFILES],
    courseCatalog: [],
    dayOverrides: [],
    events: [],
    eventsInitialized: true,
    scheduledBlocks: [],
    lastUndoEntry,
    l3Memories: [],
    evolutionProposals: [],
    episodicSampleCount: 4,
    sampleSummary,
    customPhrases: [],
    offlineReminders: [],
    llm: { baseUrl: 'https://api.example.test', model: 'm', hasApiKey: false },
    sync: { status: 'unpaired', error: null, conflictCount: 0 },
    uiSnapshot: null,
  });

  assert.equal(payload.eventsInitialized, true);
  assert.deepEqual(payload.lastUndoEntry, lastUndoEntry);
  assert.deepEqual(payload.sampleSummary, sampleSummary);
});

test('parseBridgeRequest accepts cross-device history and rollback RPCs', () => {
  for (const [method, params] of [
    ['listSyncHistoryV2', { limit: 20, entityType: 'campus_v2', entityId: 'jlu_south' }],
    ['rollbackSyncHistoryV2', { historyId: 'hist-42' }],
  ]) {
    const request = { kind: 'rpc', id: `req-${method}`, method, params };
    assert.deepEqual(parseBridgeRequest(JSON.stringify(request)), request);
  }
});

test('mergeCampusSnapshotIntoExisting preserves modelSpec/visualStyle/buildingPresets and avoids spurious coordinate churn', () => {
  const base = DEFAULT_CAMPUS_PROFILES_V2[0];
  const modelSpec = {
    palette: { roof: '#123456', facade: '#abcdef', shade: '#334455' },
    parts: [{ type: 'box', x: 0, y: 0, z: 0, w: 12, d: 10, h: 16 }],
  };
  const nodeVisualStyle = { strokeWidth: 1.5, tint: '#ffaa00' };
  const campusVisualStyle = { strokeWidth: 1.2, tint: '#224466', windowDensity: 1.5, shadowDepth: 4 };
  const buildingPresets = [{ id: 'preset-1', name: '教学主楼模板', kind: 'teaching', modelSpec }];
  const existing = {
    ...base,
    visualStyle: campusVisualStyle,
    buildingPresets,
    nodes: base.nodes.map((node, index) => (index === 0
      ? { ...node, x: 56.4, y: 174.6, w: 21.3, d: 14.2, h: 24.8, modelSpec, visualStyle: nodeVisualStyle }
      : node)),
  };

  // Viewing tabs sends reordered keys, unchanged float coordinates, and synthetic bikeMin without real changes.
  const reorderedSnapshot = {
    id: existing.id,
    name: existing.name,
    school: existing.school,
    short: existing.short,
    origin: existing.defaultStartNodeId,
    defaultGoalNodeId: existing.defaultGoalNodeId,
    nodes: existing.nodes.map((node) => ({
      aliases: [...node.aliases],
      h: node.h,
      d: node.d,
      w: node.w,
      y: node.y,
      x: node.x,
      kind: node.kind,
      code: node.code,
      name: node.name,
      id: node.id,
      open: node.open,
      peakQueue: node.peakQueue,
    })),
    edges: existing.edges.map((edge) => ({ ...edge, bikeMin: 1.8 })),
    periodSchedule: existing.periodSchedule,
  };
  const noOp = mergeCampusSnapshotIntoExisting(existing, reorderedSnapshot, []);
  assert.equal(noOp.changed, false);
  assert.equal(noOp.campus.nodes[0].x, 56.4);
  assert.equal(noOp.campus.nodes[0].y, 174.6);
  assert.deepEqual(noOp.campus.nodes[0].modelSpec, modelSpec);
  assert.deepEqual(noOp.campus.nodes[0].visualStyle, nodeVisualStyle);
  assert.deepEqual(noOp.campus.visualStyle, campusVisualStyle);
  assert.deepEqual(noOp.campus.buildingPresets, buildingPresets);

  // Moving a node actually marks changed=true while still preserving workshop fields.
  const edited = structuredClone(reorderedSnapshot);
  edited.nodes[0].x = 72;
  const updated = mergeCampusSnapshotIntoExisting(existing, edited, []);
  assert.equal(updated.changed, true);
  assert.equal(updated.campus.nodes[0].x, 72);
  assert.deepEqual(updated.campus.nodes[0].modelSpec, modelSpec);
  assert.deepEqual(updated.campus.visualStyle, campusVisualStyle);
  assert.deepEqual(updated.campus.buildingPresets, buildingPresets);
});

test('native-bridge convertNativeCampusToV4 preserves workshop fields and non-restored state-sync suppresses echo writes', async () => {
  const nativeBridge = readFileSync(new URL('../../../web_workbench/slotgrid/js/native-bridge.js', import.meta.url), 'utf8');
  const timers = [];
  const rpcCalls = [];
  const modelSpec = { palette: { roof: '#112233' }, parts: [{ type: 'box', x: 0, y: 0, z: 0, w: 10, d: 8, h: 12 }] };
  const visualStyle = { strokeWidth: 1.2, tint: '#336699', windowDensity: 1, shadowDepth: 3 };
  const buildingPresets = [{ id: 'bp-1', name: '实验楼预设', kind: 'teaching', modelSpec }];
  const campusPayload = {
    id: 'jlu_south',
    school: '吉林大学',
    name: '前卫南区',
    short: 'JLU-SOUTH',
    defaultStartNodeId: 'dorm',
    defaultGoalNodeId: 'ed',
    visualStyle,
    buildingPresets,
    nodes: [
      { id: 'dorm', name: '宿舍', code: 'DM-01', kind: 'dorm', x: 56.5, y: 174.2, w: 21, d: 14, h: 24, aliases: [], modelSpec, visualStyle: { tint: '#445566' } },
      { id: 'ed', name: '教学楼', code: 'ED-01', kind: 'teaching', x: 240, y: 70, w: 24, d: 15, h: 28, aliases: [] },
    ],
    edges: [{ id: 'e1', from: 'dorm', to: 'ed', walkMin: 5, attr: 'normal', label: '主路' }],
    periodSchedule: { id: 'p1', name: '8:00', periods: [{ startTime: '08:00', endTime: '08:45' }] },
  };
  const grid = {
    state: {
      campus: { id: 'jlu_south', nodes: [], edges: [] },
      profiles: {},
      events: [],
      placed: [],
      closed: [],
      modes: [{ id: 'walk', name: '步行', short: 'WALK', speedKmh: 4.8 }],
      phrases: { incident: [], suggest: [] },
      page: 'trip',
    },
    data: {},
    actions: {},
    views: {},
    esc: (v) => String(v ?? ''),
    btn: () => '',
    primary: () => '',
    heading: () => '',
    segment: () => '',
    fold: () => '',
    minutes: (c) => Number(c.slice(0, 2)) * 60 + Number(c.slice(3)),
    allCampuses: () => [grid.state.campus],
    reconcile() { grid.persist?.(); },
    syncCampusDisplay() {},
    reconcileReturnHome: () => true,
    render() {},
    persist() {},
    toast() {},
    close() {},
  };
  const window = {
    SLOTGRID: grid,
    ReactNativeWebView: {
      postMessage(raw) {
        const req = JSON.parse(raw);
        rpcCalls.push(req);
        if (req.method === 'bootstrap') {
          queueMicrotask(() => window.__SLOTGRID_ON_NATIVE__({
            kind: 'rpc-result', id: req.id, ok: true,
            data: { appVersion: '2.12.0', campuses: [campusPayload], activeCampusId: 'jlu_south', events: [], scheduledBlocks: [] },
          }));
        }
      },
    },
  };
  runInNewContext(nativeBridge, {
    window,
    document: { documentElement: { dataset: {} }, querySelector: () => null, activeElement: null },
    setTimeout(cb, ms) { timers.push({ cb, ms }); return timers.length; },
    clearTimeout() {},
  });
  await new Promise((resolve) => setImmediate(resolve));

  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.equal(grid.native.appVersion, '2.12.0');
  assert.deepEqual(plain(grid.state.campus.visualStyle), visualStyle);
  assert.deepEqual(plain(grid.state.campus.buildingPresets), buildingPresets);
  assert.deepEqual(plain(grid.state.campus.nodes[0].modelSpec), modelSpec);
  assert.deepEqual(plain(grid.state.campus.nodes[0].visualStyle), { tint: '#445566' });
  assert.equal(grid.state.campus.nodes[0].x, 56.5);

  const beforeTimers = timers.filter((t) => t.ms === 260).length;
  window.__SLOTGRID_ON_NATIVE__({
    kind: 'event',
    name: 'state-sync',
    payload: { sequence: 2, campuses: [campusPayload], activeCampusId: 'jlu_south' },
  });
  const afterTimers = timers.filter((t) => t.ms === 260).length;
  assert.equal(afterTimers, beforeTimers, 'remote state-sync must not schedule syncUiSnapshot echo writes');
});
