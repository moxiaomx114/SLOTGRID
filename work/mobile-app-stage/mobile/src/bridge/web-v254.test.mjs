import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { restoreBlocksAfterScheduleUndo } from '../domain/slots-v2.ts';

const date = '2026-12-10';
const source = path => readFileSync(new URL('../../../web_workbench/slotgrid/js/' + path, import.meta.url), 'utf8');
const scripts = ['profiles.js', 'topology.js', 'views/slots.js', 'views/plan.js', 'views/receipts.js', 'views/trip.js']
  .map(path => [path, source(path)]);

function fixture() {
  let now = 600;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [2026, 11, 10, 0, now])); }
    static now() { return +new Clock(); }
  }
  const handlers = new Map(), messages = [], sheets = [];
  const document = {
    documentElement: { dataset: {} }, querySelectorAll: () => [],
    getElementById: () => ({ querySelectorAll: () => [] }),
    addEventListener(type, fn) { handlers.set(type, [...(handlers.get(type) || []), fn]); },
    querySelector: selector => selector === '#incident-input' ? { value: '排队 5 分钟' } : null,
  };
  const button = (action, label, value = '', css = '') =>
    '<button class="' + css + '" data-action="' + action + '" data-value="' + value + '">' + label + '</button>';
  const campus = {
    id: 'campus', origin: 'home', school: '学校', name: '校区', stops: [],
    nodes: [['home', '宿舍'], ['b', '教学楼'], ['mail', '驿站']].map(([id, name], i) => ({ id, name, x: 60 + i * 95, y: 100 })),
    edges: [{ id: 'walk', from: 'home', to: 'mail', walkMin: 7, manualWalk: true }],
    manualCourses: [
      { id: 'morning', day: 4, start: '11:00', end: '12:00', name: '早课', nodeId: 'b' },
      { id: 'afternoon', day: 4, start: '14:00', end: '15:00', name: '午后课', nodeId: 'mail' },
    ],
  };
  const grid = {
    actions: {}, views: {}, data: { ACTIVE_TRIP: {}, CAMPUS_PRESETS: {}, EVENT_BLOCKS: [], EVOLUTION_PROPOSALS: [], MOBILITY_MODES: [] },
    esc: value => String(value ?? ''), btn: button, primary: button, icon: () => '',
    heading: (_number, _title, actions = '') => actions, segment: () => '', fold: () => '', fullMotion: () => false,
    sound() {}, persist() {}, render() {}, close() {}, markMotion() {},
    toast: msg => messages.push(msg), sheet: (...args) => sheets.push(args),
    goto(page) { this.state.page = page; }, periods: () => [],
    scheduleSettings: () => ({ firstMonday: '2026-08-31' }),
    minutes: value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3)),
    time: min => [Math.floor(min / 60), min % 60].map(part => String(part).padStart(2, '0')).join(':'),
    normalizeLunchTimes: () => ({ validRange: true, start: 720, end: 780 }),
    state: {
      campus, position: 'home', page: 'trip', phase: 'idle', weekDay: 4, planMode: 'route',
      mapScope: 'today', mapView: 'iso', mapRouteView: 'leg', dayRouteTarget: 'today', mapOpen: true,
      routeOrderCampusId: campus.id, routeOrder: [], routeIncludedEventIds: [],
      routeExcludedEventIds: [], routeSkippedEventIds: [], omit: [], omitIds: [], stop: 0,
      closed: [], overrides: {}, events: [], placed: [], queue: 0, delay: 0, drift: 0,
      threshold: 25, filter: 'all', proposals: {}, phrases: { suggest: [], incident: [] }, quiet: ['23:00', '06:30'], lunch: ['12:00', '13:00'],
      modes: [{ id: 'walk', name: '步行', short: 'WALK', speedKmh: 4.8 }],
    },
  };
  const window = { SLOTGRID: grid };
  for (const [filename, code] of scripts) runInNewContext(code, { window, document, Date: Clock }, { filename });
  grid.state.viewWeek = grid.currentTermWeek();
  const form = (id, dataset, values) => ({
    id, dataset, elements: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }])),
    matches: () => false,
  });
  const submit = target => handlers.get('submit').forEach(fn => fn({ target, preventDefault() {} }));
  return { grid, window, document, Clock, state: grid.state, at: min => { now = min; }, form, submit, sheets, messages };
}

test('legacy plan mode is ignored and a direct trip has no waypoint controls', () => {
  const { grid, state } = fixture();
  assert.match(grid.views.plan(), /待排事件池/);
  assert.doesNotMatch(grid.views.plan(), /本段动线出发|plan-mode/);
  const html = grid.views.trip();
  assert.match(html, /立即出发 · 前往 教学楼/);
  assert.match(html, /data-value="leg" aria-pressed="true">本段动线/);
  assert.doesNotMatch(html, /本趟途经点|加途经点/);
  grid.actions['route-start']();
  assert.equal(state.phase, 'travel');
  assert.equal(state.page, 'trip');
});

test('03 planning labels completed recurring events, puts them last, and leaves them out of local preview', () => {
  const { grid, state, messages } = fixture();
  state.events = [
    { id: 'meal', title: '吃饭', type: 'cycle', lastCompletedDate: date },
    { id: 'paper', title: '交报告', type: 'fixed', completed: true },
    { id: 'library', title: '去图书馆', type: 'cycle' },
    { id: 'read', title: '阅读', type: 'habit', lastCompletedDate: date },
    { id: 'run', title: '跑步', type: 'habit', lastCompletedDate: '2026-12-09' },
  ].map(event => ({ ...event, duration: 30 }));
  const html = grid.views.plan();
  assert.deepEqual([...html.matchAll(/class="event-slot" data-key="([^"]+)"/g)].map(match => match[1]),
    ['library', 'run', 'meal', 'paper', 'read']);
  assert.match(html, /吃饭 <em[^>]*>今日已完成<\/em>/);
  assert.match(html, /阅读 <em[^>]*>今日已完成<\/em>/);
  assert.match(html, /交报告 <em[^>]*>已完成<\/em>/);

  grid.gaps = () => [{ id: 'future', startMin: 900, endMin: 1140 }];
  grid.actions.auto();
  assert.deepEqual(Array.from(state.autoPreview.blocks, block => block.eventId), ['library', 'run']);
  assert.deepEqual([...state.autoPreview.deferredEventIds], []);

  state.events.find(event => event.id === 'run').lastCompletedDate = date;
  grid.actions['auto-commit']();
  assert.deepEqual(state.placed, []);
  assert.match(messages.at(-1), /待排事件已变更/);
});

test('PLAN removes the separate tactical negotiation input in favor of the unified agent command', () => {
  const { grid } = fixture();
  const html = grid.views.plan();
  assert.match(html, /id="agent-command-input"/);
  assert.doesNotMatch(html, /comms-input|TACTICAL COMMS|采纳本轮调整/);
  assert.equal(grid.actions.send, undefined);
});

function addBlock(state, { id = 'training', type = 'fixed', nodeId = 'mail', start = 635, duration = 20, status = 'placed', ...event } = {}) {
  state.events.push({ id, title: '训练 ' + id, type, nodeId, duration, ...event });
  const block = { id: id + '-block', date, eventId: id, start, duration, status };
  state.placed.push(block);
  return block;
}

test('an earlier mapped block is a neutral destination and keeps its arrival through the end time', () => {
  const { grid, state, at } = fixture();
  const block = addBlock(state);
  grid.setManualPosition('home');
  const trip = grid.trip();
  const route = grid.route(trip);
  assert.deepEqual([trip.targetKind, trip.targetBlock?.id, trip.targetBlock?.nodeId, trip.targetEvent?.id, trip.destination],
    ['block', block.id, 'mail', 'training', 'mail']);
  assert.deepEqual([route.duration, route.margin, route.isFreeErrand, route.critical, grid.critical(route)], [7, null, true, false, false]);
  assert.equal(grid.computeMapBeat(trip, route).beat, 'transit');
  assert.match(grid.map(), /class="wire"/);
  state.mapView = 'graph';
  assert.match(grid.map(), /data-beat="transit"[\s\S]*7 分[\s\S]*训练 training/);
  assert.match(grid.views.trip(), /立即出发 · 前往 驿站/);
  assert.doesNotMatch(grid.views.trip(), /到课余量/);
  grid.actions['route-start']();
  assert.equal(state.phase, 'travel');
  assert.doesNotMatch(grid.views.trip(), /直接前往下一课程|到课余量/);
  at(658);
  grid.actions.arrive();
  assert.deepEqual([state.position, state.manualPositionAt.min, state.phase], ['mail', 658, 'finish']);
  assert.match(grid.views.trip(), /开始专注执行/);
  assert.doesNotMatch(grid.views.trip(), /进入上课安静态/);
  grid.actions['block-trip-focus']();
  assert.deepEqual([state.phase, state.focus.blockId], ['focus', block.id]);
});

test('a block ties after a course, skips ineligible entries, and stays routable while running', () => {
  const { grid, state, at } = fixture();
  state.campus.manualCourses.push({ id: 'online', day: 4, start: '10:15', end: '10:45', nodeId: 'mail', delivery: 'online' });
  addBlock(state, { id: 'same-time', start: 660 });
  addBlock(state, { id: 'done', start: 605, status: 'done' });
  addBlock(state, { id: 'bumped', start: 606, status: 'bumped' });
  addBlock(state, { id: 'completed', start: 607, completed: true });
  addBlock(state, { id: 'unmapped', start: 608, nodeId: 'unknown' });
  assert.deepEqual([grid.trip().targetKind, grid.trip().destination], ['course', 'b']);
  at(665);
  assert.equal(grid.trip().targetKind, 'course');
  at(925);
  addBlock(state, { start: 920 });
  grid.setManualPosition('home');
  assert.equal(grid.maybeAutoFocus(), false);
  assert.equal(grid.computeMapBeat(grid.trip(), grid.route()).beat, 'transit');
  state.position = 'mail';
  assert.equal(grid.computeMapBeat(grid.trip(), grid.route()).beat, 'resident');
  state.mapView = 'graph';
  assert.doesNotMatch(grid.map(), /同楼直转|leg-mode/);
  at(941);
  assert.equal(grid.computeMapBeat(grid.trip(), grid.route()).beat, 'resident');
});

test('a scheduled errand is the final destination even when explicitly included as a waypoint', async () => {
  const { grid, state, at } = fixture();
  at(910);
  const block = addBlock(state, { id: 'pickup', type: 'errand', start: 940 });
  state.events.push({ id: 'via', type: 'errand', nodeId: 'b', title: '交表', duration: 5 });
  state.routeIncludedEventIds = ['pickup', 'via'];
  const trip = grid.trip();
  assert.deepEqual(Array.from(trip.stops, stop => stop.eventId), ['via']);
  assert.deepEqual(Array.from(grid.route(trip).legs, leg => leg.to), ['b', 'mail']);
  assert.match(grid.views.trip(), /id="route-map-content"[\s\S]*本趟途经点[\s\S]*交表/);
  grid.actions['map-toggle']();
  assert.doesNotMatch(grid.views.trip(), /本趟途经点/);
  grid.actions['route-start']();
  grid.actions.arrive();
  assert.deepEqual([state.position, state.phase], ['b', 'handle']);
  grid.actions.clear();
  assert.deepEqual([state.phase, grid.trip().destination], ['travel', 'mail']);
  grid.actions.arrive();
  assert.match(grid.views.trip(), /标记完成/);
  await grid.actions['block-trip-complete']();
  assert.deepEqual([state.position, state.phase, state.events[0].completed, block.status], ['mail', 'idle', true, 'done']);
});

test('day timeline shows a same-building countdown and identifies cross-building departure points', () => {
  const { grid, state } = fixture();
  state.campus.manualCourses = [];
  addBlock(state, { id: 'early', nodeId: 'home', start: 570 });
  addBlock(state, { id: 'local', nodeId: 'home', start: 624 });
  addBlock(state, { id: 'away', nodeId: 'mail', start: 670 });
  addBlock(state, { id: 'back', nodeId: 'home', start: 710 });
  state.mapRouteView = 'day';
  const timeline = grid.views.trip().split('<ol class="day-timeline"')[1];
  assert.match(timeline, /<small>距开始 24 分<\/small>/);
  assert.match(timeline, /从 宿舍 前往 · 7 分/);
  assert.match(timeline, /从 驿站 回寝 · 7 分/);
  assert.doesNotMatch(timeline, /通勤 0 分| · 距开始/);
});

test('an empty timetable gap opens a picker in Slots and supports placement or explicit route preview', () => {
  const { grid, state, at, sheets, messages } = fixture();
  state.page = 'slots';
  at(1000);
  const gap = grid.gaps(4, state.viewWeek).at(-1);
  const value = [gap.week, gap.day, gap.id, gap.startMin].join('|');
  state.events.push({ id: 'pool', title: '待排任务', type: 'fixed', duration: 30 },
    { id: 'hidden', title: '外校区任务', campusId: 'other', type: 'fixed', duration: 30 });
  grid.actions.gap(value);
  assert.equal(state.page, 'slots');
  assert.equal(state.routeWindow, undefined);
  assert.match(sheets.at(-1).join(' '), /FILL GAP · 填入空窗[\s\S]*16:40 — 23:00 · 380 分可用[\s\S]*待排任务/);
  assert.doesNotMatch(sheets.at(-1).join(' '), /外校区任务/);
  const pick = sheets.at(-1)[2].match(/data-action="gap-fill-event" data-value="([^"]+)"/)[1];
  grid.actions['gap-fill-event'](pick);
  assert.deepEqual([state.page, state.placed[0].start, state.placed[0].duration], ['slots', 1000, 30]);
  assert.match(messages.at(-1), /已落位 30 分/);
  const remaining = [gap.week, gap.day, gap.id, 1030].join('|');
  state.build = true;
  grid.actions.gap(remaining);
  assert.match(sheets.at(-1).join(' '), /前往 03 规划新建待办 →/);
  grid.actions['gap-route-preview'](remaining);
  assert.deepEqual([state.page, state.routeWindow.start, state.mapRouteView], ['trip', 1030, 'leg']);
  state.page = 'slots';
  at(1380);
  grid.actions.gap(remaining);
  assert.equal(messages.at(-1), '该时段已经结束');
  assert.equal(state.page, 'slots');
  grid.actions['gap-new-event']();
  assert.deepEqual([state.page, state.manual], ['plan', true]);
});

test('a timetable gap previews in Trip and cannot start or replace a live return', () => {
  const { grid, state, at } = fixture();
  at(781);
  grid.setManualPosition('b');
  grid.actions['return-home-start']();
  const home = state.returnHome;
  assert.equal(grid.actions['view-day-route'], undefined);
  state.page = 'trip';
  grid.actions['map-route-view']('day');
  grid.actions['day-route-target']('selected');
  assert.deepEqual([state.page, state.mapRouteView, state.dayRouteTarget, state.mapOpen], ['trip', 'day', 'selected', true]);
  grid.actions['plan-day-leg']('1');
  assert.equal(state.returnHome, home);
  assert.equal(grid.trip().destination, 'home');
  assert.match(grid.views.trip(), /退出预览/);
  grid.startPlannedTrip();
  assert.equal(state.returnHome, home);
  grid.actions['exit-route-preview']();
  assert.equal(state.routeWindow, null);
  assert.equal(state.returnHome, home);
});

test('the real app render keeps an idle routeWindow and normalizes the legacy plan scene', () => {
  const { grid, state, window, document, Clock } = fixture();
  const stored = JSON.stringify({ ...state, routeWindow: { date, day: 4, week: state.viewWeek, start: 615, end: 660 } });
  const elements = new Map();
  document.body = { dataset: {} };
  document.querySelector = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      dataset: {}, children: [], style: { setProperty() {} }, classList: { toggle() {}, add() {} },
      querySelectorAll: () => [], focus() {},
    });
    return elements.get(selector);
  };
  Object.assign(grid, {
    motionCue: () => null, patchHTML: (el, html) => { el.innerHTML = html; }, tickTrip() {}, tickTopology() {},
  });
  runInNewContext(source('app.js'), {
    window, document, Date: Clock, location: { protocol: 'file:' }, setInterval() {}, setTimeout() {}, clearTimeout() {},
    localStorage: { getItem: () => stored, setItem() {} },
  });
  assert.equal(grid.state.routeWindow.start, 615);
  assert.match(document.querySelector('#screen').innerHTML, /退出预览/);
  grid.startPlannedTrip();
  assert.equal(grid.state.phase, 'idle');
  grid.goto('plan');
  assert.equal(document.querySelector('#screen').dataset.scene, 'plan/events');
  assert.doesNotMatch(document.querySelector('#screen').innerHTML, /本段动线出发/);
});

test('native Back dismisses sheet, wire mode, block building, focus and route previews in order', () => {
  const { grid, state, window, document, Clock } = fixture();
  const overlay = { children: [{}] }, navigation = [];
  document.querySelector = selector => selector === '#overlay' ? overlay : null;
  grid.close = () => { overlay.children = []; };
  window.ReactNativeWebView = { postMessage(raw) {
    const message = JSON.parse(raw);
    if (message.kind === 'ui-nav') navigation.push(message.canHandleBack);
  } };
  runInNewContext(source('native-bridge.js'), { window, document, Date: Clock, setTimeout: () => 0, clearTimeout() {} });
  const back = () => window.__SLOTGRID_ON_NATIVE__({ kind: 'event', name: 'native-back' });
  Object.assign(state, { page: 'slots', wireMode: true, build: true, phase: 'focus', focus: { dismissKey: 'focus' },
    routeWindow: { date, start: 620, end: 660, backView: 'day' } });
  back();
  assert.deepEqual([overlay.children.length, state.wireMode, state.build], [0, true, true]);
  back();
  assert.deepEqual([state.wireMode, state.build], [false, true]);
  back();
  assert.deepEqual([state.page, state.build], ['slots', false]);
  back();
  assert.deepEqual([state.page, state.phase], ['trip', 'focus']);
  back();
  assert.deepEqual([state.routeWindow, state.phase], [null, 'focus']);
  back();
  assert.equal(state.mapRouteView, 'leg');
  back();
  assert.equal(state.phase, 'idle');
  assert.equal(navigation.at(-1), false);
});

test('block edits validate course, lunch, occupied slots and split balance before saving a stable manual ID', () => {
  const { grid, state, form, submit, sheets, messages } = fixture();
  const writes = [];
  grid.onDateBlocksChanged = day => writes.push(day);
  grid.refreshAfterChange = () => {};
  state.events.push({ id: 'task', type: 'ddl', duration: 45, title: '拆块任务' }, { id: 'other', type: 'fixed', duration: 10 });
  const legacyId = 'task-' + date + '-620';
  const block = { id: legacyId, date, eventId: 'task', start: 620, duration: 15, status: 'placed', source: 'auto', gapId: 'old-gap' };
  state.placed.push(
    { id: 'later', date, eventId: 'task', start: 930, duration: 20, status: 'placed' },
    { id: 'busy', date, eventId: 'other', start: 805, duration: 10, status: 'placed' },
    block,
  );
  grid.actions['block-edit'](legacyId);
  assert.match(sheets.at(-1).join(' '), /调整时段[\s\S]*拆块任务[\s\S]*type="time"/);
  const save = (start, duration) => submit(form('block-time-form', { id: legacyId }, { start, duration }));
  for (const [start, duration] of [['10:55', '15'], ['12:55', '15'], ['13:20', '10'], ['15:05', '26']]) {
    save(start, duration);
    assert.equal(block.start, 620, messages.at(-1));
  }
  save('13:00', '25');
  assert.deepEqual([block.id, block.start, block.duration, block.gapId, block.source, block.partIndex, block.partTotal],
    [legacyId, 780, 25, 'gap-' + date + '-780-840', 'manual', 1, 2]);
  assert.deepEqual(writes, [date]);
  state.events[0].duration += 10;
  const gap = grid.gaps(4, state.viewWeek, date).find(item => item.startMin < 620 && item.endMin > 620);
  assert.equal(grid.place('task', gap, 620), 10);
  assert.equal(new Set(state.placed.map(item => item.id)).size, 4);
});

test('a misplaced block has an editor with daily balance for recurring events', () => {
  const { grid, state, form, submit } = fixture();
  const event = { id: 'habit', title: '训练', type: 'habit', duration: 30 };
  const today = { id: 'today', eventId: event.id, date, start: 300, duration: 10, status: 'placed' };
  state.events.push(event);
  state.placed.push(today, { ...today, id: 'tomorrow', date: '2026-12-11', start: 780, duration: 30 });
  assert.match(grid.views.slots(), /data-action="block-edit" data-value="today"/);
  const save = (start, duration) => submit(form('block-time-form', { id: 'today' }, { start, duration }));
  grid.canEditDateBlocks = () => false;
  save('13:00', '25');
  assert.equal(today.start, 300);
  grid.canEditDateBlocks = () => true;
  save('06:25', '5');
  assert.equal(today.start, 300);
  event.type = 'ddl';
  save('13:00', '25');
  assert.equal(today.start, 300);
  event.type = 'habit';
  save('13:00', '25');
  assert.deepEqual([today.start, today.duration, today.partIndex, today.partTotal], [780, 25, 1, 1]);
});

test('completed future blocks stay on the timetable and leave the live FREE window open', () => {
  const { grid, state, at, document } = fixture();
  at(16 * 60 + 5);
  addBlock(state, { id: 'first-done', start: 980, status: 'done' });
  addBlock(state, { id: 'second-done', start: 1020, status: 'done' });
  const gap = grid.gaps(4, state.viewWeek, date).find(item => item.endMin === 1380);
  assert.deepEqual(Array.from(grid.spaces(gap), pair => Array.from(pair)), [[900, 980], [1000, 1020], [1040, 1380]]);
  assert.match(grid.views.slots(), /训练 first-done[\s\S]*DONE/);
  assert.equal(grid.currentGap().mins, 415);
  assert.equal(grid.currentLiveGap().mins, 415);
  const strip = {};
  document.querySelector = selector => selector === '#live-strip' ? strip : null;
  grid.syncCampusDisplay();
  assert.match(strip.innerHTML, /FREE 415M/);
});

test('planning clears a saved emergency and keeps completed events last in stable order', () => {
  const { grid, state } = fixture();
  const events = [['done-a', true], ['todo-a', false], ['done-b', true], ['todo-b', false]];
  state.events = events.map(([id, completed]) => ({ id, completed, title: id, type: 'fixed', duration: 10 }));
  state.emergency = true;
  grid.reconcile();
  assert.equal(state.emergency, false);
  const html = grid.views.plan();
  assert.doesNotMatch(html, /data-action="emergency"/);
  assert.deepEqual([...html.matchAll(/data-action="event-edit" data-value="([^"]+)"/g)].map(match => match[1]),
    ['todo-a', 'todo-b', 'done-a', 'done-b']);
});

test('incident is available for a pending or active trip and an empty standby clears delay', () => {
  const { grid, state, at } = fixture();
  const incident = /data-action="incident"/;
  state.delay = 5;
  grid.syncLiveState();
  assert.equal(state.delay, 5);
  assert.match(grid.views.trip(), incident);
  at(970);
  grid.syncLiveState();
  assert.equal(state.delay, 0);
  state.delay = 8;
  assert.doesNotMatch(grid.views.trip(), incident);
  assert.equal(state.delay, 0);
  grid.setManualPosition('home');
  addBlock(state, { start: 990 });
  assert.match(grid.views.trip(), incident);
  grid.actions['route-start']();
  assert.equal(state.phase, 'travel');
  assert.match(grid.views.trip(), incident);
});

test('explicit free errands clear stale skips, compute real travel and get a neutral incident ETA', () => {
  const { grid, state, at, messages, sheets } = fixture();
  at(910);
  state.events.push({ id: 'pickup', type: 'errand', nodeId: 'mail', title: '取件', duration: 8 });
  state.placed.push({ id: 'calendar', eventId: 'pickup', date, start: 940, duration: 8, status: 'placed' });
  state.routeExcludedEventIds = state.routeSkippedEventIds = state.omitIds = ['pickup'];
  assert.doesNotMatch(grid.views.trip(), /按当前顺路出发/);
  grid.actions['focus-route']('pickup');
  Object.assign(state, { simRisk: true, hardLocked: true, mapView: 'graph' });
  const route = grid.route();
  assert.deepEqual([route.duration, route.handling, route.margin, route.isFreeErrand, grid.critical(route)], [7, 8, null, true, false]);
  assert.match(grid.views.trip(), /FREE ERRAND · 自由顺路[\s\S]*预计 15:25 办完/);
  assert.doesNotMatch(grid.views.trip(), /到课余量/);
  assert.match(grid.map(), /自由顺路/);
  assert.doesNotMatch(grid.map(), /到课余量/);
  grid.actions['incident-submit']();
  assert.match(messages.at(-1), /预计 15:30 办完/);
  assert.equal(sheets.length, 0);
  state.position = 'mail';
  assert.deepEqual([grid.route().legs[0].source, grid.route().duration, grid.route().handling], ['same', 0, 8]);
});

test('adding and removing map waypoints updates the active chain without deleting events or blocks', () => {
  const { grid, state, at } = fixture();
  at(910);
  state.events.push({ id: 'pickup', type: 'errand', nodeId: 'mail', title: '取件', duration: 8 },
    { id: 'stop-two', type: 'errand', nodeId: 'b', title: '交表', duration: 5 });
  state.placed.push({ id: 'calendar', date, eventId: 'pickup', status: 'placed', start: 870, duration: 8 });
  grid.actions['wire-toggle']();
  grid.actions.node('mail');
  assert.match(grid.views.trip(), /按当前顺路出发/);
  assert.equal(grid.computeMapBeat(grid.trip(), grid.route()).beat, 'transit');
  grid.actions['route-start']();
  grid.actions.node('b');
  grid.actions['stop-up']('stop-two');
  assert.deepEqual([...state.activeStopIds], ['stop-two', 'pickup']);
  assert.equal(state.currentStopId, 'stop-two');
  grid.actions['route-stop-remove']('pickup');
  assert.equal(state.events.length, 2);
  assert.equal(state.placed.length, 1);
  assert.deepEqual([...state.activeStopIds], ['stop-two']);
  grid.actions.node('mail');
  assert.deepEqual([...state.activeStopIds], ['stop-two', 'pickup']);
});

test('focus waypoints keep the paused timer and focus destination', () => {
  const { grid, state, at } = fixture();
  at(910);
  state.events.push({ id: 'pickup', type: 'errand', nodeId: 'mail', title: '取件', duration: 8 });
  state.focus = { eventId: 'study', nodeId: 'b', status: 'paused', elapsedMs: 1200, plannedMin: 15, extraMin: 0 };
  state.phase = 'focus';
  grid.actions['focus-route-plan']();
  grid.actions['focus-route-waypoints']();
  assert.equal(state.wireMode, true);
  grid.actions.node('mail');
  assert.deepEqual([state.page, state.phase, state.focus.status, state.focus.elapsedMs, grid.trip().destination],
    ['trip', 'focus', 'paused', 1200, 'b']);
  assert.deepEqual(Array.from(grid.route().legs, leg => leg.to), ['mail', 'b']);
});

test('new waypoints and receipt edits share the confirmed native event write', async () => {
  const { grid, state, window, document, Clock, form, submit, messages } = fixture();
  const writes = [];
  const eventRows = new Map();
  window.ReactNativeWebView = { postMessage(raw) {
    const request = JSON.parse(raw);
    if (request.method !== 'upsertEvent') return;
    const event = request.params.event;
    writes.push(event);
    eventRows.set(event.id, { ...event, durationMin: event.duration, category: event.type,
      credential: { kind: 'pickup', code: event.pickupCode, note: event.note } });
    queueMicrotask(() => window.__SLOTGRID_ON_NATIVE__({ kind: 'rpc-result', id: request.id, ok: true,
      data: { events: [...eventRows.values()] } }));
  } };
  runInNewContext(source('native-bridge.js'), { window, document, Date: Clock, setTimeout: () => 0, clearTimeout() {} });
  grid.actions['wire-toggle']();
  grid.actions.node('home');
  assert.match(messages.at(-1), /起点与终点由系统固定/);
  assert.equal(writes.length, 0);
  grid.actions.node('mail');
  await new Promise(resolve => setImmediate(resolve));
  const id = writes[0].id;
  assert.deepEqual([...state.routeIncludedEventIds], [id]);
  assert.match(messages.at(-1), /顺路经停已加入本趟/);
  submit(form('receipt-form', { id }, { kind: '取件码', code: 'a-123', note: '东侧货架', node: 'mail' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes[1].id, id);
  assert.equal(state.events[0].pickupCode, 'A-123');
  assert.deepEqual([...state.routeIncludedEventIds], [id]);
});

test('file import previews AI and local results, ignores stale responses, and saves only the latest confirmation', async () => {
  const { grid, window, document, Clock, state, sheets, messages } = fixture();
  const calls = [];
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const reply = (request, result) => window.__SLOTGRID_ON_NATIVE__({ kind: 'rpc-result', id: request.id, ok: true,
    data: { campusId: request.params.targetCampusId, requestSeq: request.params.requestSeq, ...result } });
  const course = { title: '数学', weekdays: [4], time: 480, end_time: 540, place: '教学楼', valid_from: date, valid_to: date };
  state.page = 'setup';
  window.ReactNativeWebView = { postMessage(raw) {
    const request = JSON.parse(raw);
    if (['pickScheduleFile', 'reparseScheduleFile', 'commitScheduleImport'].includes(request.method)) calls.push(request);
  } };
  const context = { window, document, Date: Clock, setTimeout: () => 0, clearTimeout() {} };
  runInNewContext(source('views/setup.js'), context);
  runInNewContext(source('native-bridge.js'), context);
  grid.native.llm.hasApiKey = true;
  const opening = grid.actions['native-pick-schedule']();
  await flush();
  assert.match(grid.renderScheduleFilePicker(grid.native.scheduleFileLoading), /AI 正在解析课表文件/);
  reply(calls[0], { parserMode: 'ai', filename: 'schedule.xlsx', courses: [course], existingCount: 0 });
  await opening;
  assert.match(sheets.at(-1).join(' '), /AI 智能解析[\s\S]*改用本地解析/);
  assert.deepEqual(calls.map(call => call.method), ['pickScheduleFile']);
  const reparsing = grid.actions['native-reparse-schedule']('local');
  await flush();
  assert.equal(calls[1].method, 'reparseScheduleFile');
  assert.equal(calls[1].params.mode, 'local');
  assert.ok(calls[1].params.requestSeq > calls[0].params.requestSeq);
  reply(calls[1], { parserMode: 'local', filename: 'schedule.xlsx', courses: [], existingCount: 0,
    fallbackReason: 'AI 解析未成功，已自动回退本地解析' });
  await reparsing;
  assert.match(sheets.at(-1).join(' '), /本地规则解析[\s\S]*自动回退本地解析[\s\S]*用 AI 重新解析/);
  assert.doesNotMatch(sheets.at(-1).join(' '), /native-confirm-schedule/);
  const stale = grid.actions['native-reparse-schedule']('ai');
  await flush();
  const latest = grid.actions['native-pick-schedule']();
  await flush();
  reply(calls[3], { parserMode: 'local', filename: 'latest.json', courses: [course], existingCount: 0 });
  await latest;
  reply(calls[2], { parserMode: 'ai', filename: 'stale.xlsx', courses: [course], existingCount: 0 });
  await stale;
  assert.match(sheets.at(-1).join(' '), /latest\.json/);
  grid.actions['native-confirm-schedule']('replace');
  await flush();
  assert.equal(calls[4].method, 'commitScheduleImport');
  assert.equal(calls[4].params.requestSeq, calls[3].params.requestSeq);
  assert.equal(calls[4].params.requireEmpty, true);
  reply(calls[4], { courses: [course] });
  await flush();
  assert.match(messages.at(-1), /课表已保存/);
  await grid.actions['native-reparse-schedule']('ai');
  assert.equal(calls.length, 5);
});

test('native and standalone undo preserve subsequently edited blocks', () => {
  const { grid, state } = fixture();
  const block = (id, start, source = 'auto') => ({ id, eventId: id, date, gapId: 'gap', start, duration: 15, source, status: 'placed' });
  const auto = block('edited', 620), removable = block('auto', 805), conflict = block('old', 790);
  const manual = { ...auto, source: 'manual', start: 792 };
  const later = { ...removable, id: 'later', gapId: 'rebound', start: 922 };
  const original = { ...later, gapId: 'gap' };
  state.events.push(...[auto, removable, conflict, later].map(item => ({ id: item.eventId, type: 'ddl', duration: 15 })));
  state.placed = [manual, removable, later];
  state.lastAutoUndo = { date, beforeBlocks: [conflict], addedBlocks: [auto, removable, original] };
  grid.actions['auto-undo']();
  assert.deepEqual(Array.from(state.placed, item => item.id), ['edited', 'later']);
  const toNative = item => ({ ...item, startMin: item.start, endMin: item.start + item.duration });
  const restored = restoreBlocksAfterScheduleUndo([manual, removable, later].map(toNative), {
    beforeBlocks: [toNative(conflict)], afterBlocks: [auto, removable, original].map(toNative),
  });
  assert.deepEqual(restored.map(item => item.id), ['edited', 'later']);
});
