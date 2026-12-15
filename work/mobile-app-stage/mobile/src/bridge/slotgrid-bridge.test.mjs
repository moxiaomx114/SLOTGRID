import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_CAMPUS_PROFILES_V2 } from '../domain/campus-v2.ts';
import { DEFAULT_MOBILITY_PROFILES } from '../domain/contracts.ts';
import {
  dispatchSlotgridBridgeCall,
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
