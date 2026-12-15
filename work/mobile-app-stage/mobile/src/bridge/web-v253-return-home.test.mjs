import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const scripts = ['profiles.js', 'topology.js', 'views/slots.js', 'views/plan.js', 'views/trip.js']
  .map(path => [path, readFileSync(new URL('../../../web_workbench/slotgrid/js/' + path, import.meta.url), 'utf8')]);
const nativeBridge = readFileSync(new URL('../../../web_workbench/slotgrid/js/native-bridge.js', import.meta.url), 'utf8');

function loadGrid(originName = '北苑一', firstMin = 708) {
  let now = firstMin;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [2026, 11, 10, 0, now])); }
    static now() { return +new Clock(); }
  }
  const nodes = [
    ['home', originName], ['am', '李四光教学楼'], ['pm', '逸夫楼'], ['mail', '菜鸟驿站'], ['food', '食堂'],
  ].map(([id, name], i) => ({ id, name, code: 'N' + i, x: 45 + i * 54, y: 73 + i * 17 }));
  const campus = {
    id: 'campus', origin: 'home', defaultGoalNodeId: 'pm', nodes,
    edges: [{ id: 'return', from: 'am', to: 'home', walkMin: 8, manualWalk: true }],
    manualCourses: [
      { id: 'morning', day: 4, name: '上午课', start: '10:05', end: '11:40', nodeId: 'am' },
      { id: 'afternoon', day: 4, name: '下午课', start: '13:30', end: '15:10', nodeId: 'pm' },
    ],
  };
  const messages = [];
  const button = (action, label, value = '', css = '') =>
    '<button class="' + css + '" data-action="' + action + '" data-value="' + value + '">' + label + '</button>';
  const grid = {
    data: { CAMPUS_PRESETS: {}, ACTIVE_TRIP: {}, MOBILITY_MODES: [] }, actions: {}, views: {},
    esc: value => String(value ?? ''), icon: () => '', heading: () => '', segment: () => '',
    minutes: clock => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3)),
    time: min => [Math.floor(min / 60), min % 60].map(part => String(part).padStart(2, '0')).join(':'),
    btn: button, primary: button, ticketButton: () => '', sheet() {}, close() {}, render() {}, persist() {},
    goto(page) { this.state.page = page; }, toast: msg => messages.push(msg), fullMotion: () => false,
    normalizeLunchTimes: () => ({ validRange: true, start: 720, end: 795 }),
    state: {
      campus, position: 'am', phase: 'idle', page: 'trip', weekDay: 4, planMode: 'route',
      mapScope: 'today', mapView: 'iso', mapRouteView: 'leg', dayRouteTarget: 'today', mapOpen: true,
      routeOrderCampusId: campus.id, routeOrder: ['pickup'], routeExcludedEventIds: ['other'],
      closed: [], overrides: {}, stop: 0, placed: [], omit: [], queue: 0, drift: 0, delay: 0,
      events: [{ id: 'pickup', type: 'errand', nodeId: 'mail', title: '取件', duration: 4 }],
      modes: [{ id: 'walk', name: '步行', short: 'WALK', speedKmh: 4.8 }],
      quiet: ['22:00', '06:30'], lunch: ['12:00', '13:15'],
    },
  };
  const document = { addEventListener() {}, querySelector: selector => selector === '#incident-input' ? { value: '等 5 分钟' } : null };
  for (const [filename, code] of scripts) runInNewContext(code, { window: { SLOTGRID: grid }, document, Date: Clock }, { filename });
  grid.periods = () => [];
  grid.scheduleSettings = () => ({ firstMonday: '2026-08-31' });
  return { grid, s: grid.state, Clock, messages, at: min => { now = min; } };
}

test('return starts independently with a direct ETA and accepts incident delay', () => {
  const { grid, s, at } = loadGrid();
  assert.match(grid.views.trip(), /⌂ 回北苑一/);
  grid.actions['return-home-start']();
  assert.equal(s.phase, 'travel');
  assert.equal(grid.trip().isReturnHome, true);
  assert.equal(grid.trip().destination, 'home');
  assert.equal(grid.trip().stops.length, 0);
  assert.equal(grid.route().margin, null);
  assert.equal(grid.critical(), false);
  assert.match(grid.views.trip(), /预计 11:56 归寝/);
  assert.doesNotMatch(grid.views.trip(), /到课余量|进入上课安静态|直接前往下一课程/);
  at(711);
  assert.match(grid.views.trip(), /通行 5 分/);
  assert.match(grid.views.trip(), /预计 11:56 归寝/);
  grid.actions['incident-submit']();
  s.mapView = 'graph';
  assert.match(grid.map(), /\/\/ RETURN HOME · 返程直连[\s\S]*预计 12:01 归寝/);
  assert.doesNotMatch(grid.map(), /到课余量/);
});

test('11:48 arrival stays put at lunch and connects the 13:15 afternoon leg', () => {
  const { grid, s, at } = loadGrid('北苑一', 700);
  grid.actions['return-home-start']();
  at(708);
  assert.match(grid.views.trip(), /✓ 已回到 北苑一/);
  grid.actions.arrive();
  assert.equal(s.returnHome, null);
  assert.equal(s.phase, 'idle');
  assert.deepEqual({ ...s.manualPositionAt }, { campusId: 'campus', date: '2026-12-10', min: 708 });
  assert.equal(grid.computeMapBeat(grid.trip(), grid.route()).beat, 'transit');
  assert.match(grid.map(), /class="wire"/);
  assert.doesNotMatch(grid.views.trip(), /return-home-start/);
  at(750);
  grid.syncLiveState();
  assert.equal(s.position, 'home');
  at(795);
  const itinerary = grid.dayItinerary('today');
  assert.equal(itinerary.legs.find(leg => leg.state === 'active').from, 'home');
  assert.match(grid.views.trip(), /立即出发 · 前往 逸夫楼/);
  grid.actions['route-start']();
  assert.equal(grid.trip().departFrom, 'home');
  assert.equal(grid.trip().destination, 'pm');
  assert.equal(s.page, 'trip');
  at(910);
  s.phase = 'idle';
  grid.syncLiveState();
  assert.equal(s.position, 'pm');
});

test('return expires at the next class and after a skipped class boundary', () => {
  const { grid, s, at, messages } = loadGrid();
  grid.actions['return-home-start']();
  at(810);
  grid.syncLiveState();
  assert.equal(s.returnHome, null);
  assert.equal(s.phase, 'idle');
  assert.equal(s.position, 'am');
  assert.equal(s.wireMode, false);
  grid.actions['return-home-start']();
  assert.equal(messages.at(-1), '当前正在上课，下课后可一键返程');
  at(708);
  s.phase = 'idle';
  s.position = 'am';
  grid.actions['return-home-start']();
  at(911);
  grid.syncLiveState();
  assert.equal(s.returnHome, null);
  assert.equal(s.position, 'pm');
});

test('return waypoints use stable stop IDs and keep the ordinary route order isolated', () => {
  const { grid, s, messages } = loadGrid();
  grid.actions['return-home-start']();
  s.mapView = 'graph';
  grid.actions['return-home-plan']();
  assert.equal(s.page, 'trip');
  assert.equal(s.mapOpen, true);
  assert.equal(s.wireMode, true);
  assert.equal(s.mapView, 'iso');
  assert.match(messages.at(-1), /在沙盘点选要顺路经过的建筑/);
  assert.doesNotMatch(grid.views.trip(), /本趟途经点/);
  assert.equal(grid.trip().isReturnHome, true);
  grid.actions.node('pm');
  grid.actions['return-home-add-event']('pickup');
  const [first, second] = s.returnHome.stops;
  grid.actions['stop-up'](second.id);
  assert.equal(s.returnHome.stops[0], first);
  s.returnHome.stops.reverse();
  assert.equal(grid.route().stops[0].nodeId, 'pm');
  grid.actions.arrive();
  assert.equal(s.position, 'pm');
  grid.actions.clear();
  grid.actions.arrive();
  assert.equal(s.position, 'mail');
  grid.actions.clear();
  grid.actions.arrive();
  assert.equal(s.position, 'home');
  assert.deepEqual(s.routeOrder, ['pickup']);
  assert.deepEqual(s.routeExcludedEventIds, ['other']);
});

test('full-day 2D adds an editable dashed tail from the latest end, including midnight rollover', () => {
  const { grid, s, at } = loadGrid('北苑一', 1435);
  s.campus.manualCourses[0].end = '23:55';
  s.campus.manualCourses[1].start = '23:50';
  s.campus.manualCourses[1].end = '23:52';
  s.mapView = 'graph';
  const itinerary = grid.dayItinerary('today');
  assert.match(grid.map(false, itinerary), /is-return-tail[\s\S]*data-value="am->home"[\s\S]*⌂ 返寝 · 北苑一[\s\S]*次日 00:03[\s\S]*⌂ 返寝出发 →/);
  assert.equal(itinerary.items.length, 2);
  assert.equal(itinerary.legs.length, 2);
  s.mapView = 'iso';
  assert.doesNotMatch(grid.map(false, itinerary), /is-return-tail|返寝出发/);
  s.mapView = 'graph';
  at(1420);
  assert.match(grid.map(false, grid.dayItinerary('today')), /次日 00:03/);
  assert.doesNotMatch(grid.map(false, grid.dayItinerary('today')), /返寝出发/);
  s.campus.manualCourses[0].nodeId = 'home';
  assert.doesNotMatch(grid.map(false, grid.dayItinerary('today')), /is-return-tail/);
});

test('all-clear standby keeps cables off and a library origin uses resident copy', () => {
  const { grid, s } = loadGrid('图书馆', 911);
  s.position = 'pm';
  assert.match(grid.views.trip(), /⌂ 回图书馆（预计 \d+ 分）/);
  assert.doesNotMatch(grid.map(), /class="wire"|wire-pill|current-head/);
  s.mapView = 'graph';
  assert.match(grid.map(), /⌂ 回图书馆（预计 \d+ 分）/);
  grid.actions['return-home-start']();
  assert.match(grid.views.trip(), /预计 \d\d:\d\d 抵达/);
  grid.actions.arrive();
  s.mapView = 'iso';
  assert.match(grid.map(), /◉ 当前驻留/);
  assert.doesNotMatch(grid.views.trip(), /return-home-start/);
});

test('a legacy location snapshot migrates and a class ending in the same minute preserves it', () => {
  const { grid, s } = loadGrid('北苑一', 700);
  s.position = 'home';
  s.manualPositionDate = grid.localTodayIso();
  grid.syncLiveState();
  assert.deepEqual({ ...s.manualPositionAt }, { campusId: 'campus', date: '2026-12-10', min: 700 });
  assert.equal(s.position, 'home');
  assert.equal(s.manualPositionDate, undefined);
  s.campus.origin = 'missing';
  assert.doesNotMatch(grid.views.trip(), /return-home-start/);
});

test('removing the configured origin exits return without moving the traveler', () => {
  const { grid, s } = loadGrid();
  grid.actions['return-home-start']();
  grid.actions['wire-toggle']();
  s.campus.nodes = s.campus.nodes.filter(node => node.id !== 'home');
  grid.afterMapChange('home');
  assert.equal(s.returnHome, null);
  assert.equal(s.position, 'am');
  assert.equal(s.phase, 'idle');
  assert.equal(s.wireMode, false);
  assert.doesNotMatch(grid.views.trip(), /return-home-start/);
});

test('native bootstrap preserves direct travel and backup restore persists cleared transit state', async () => {
  const { grid, s, Clock } = loadGrid();
  grid.actions['set-position']('am');
  grid.actions['return-home-start']();
  const snapshot = structuredClone(s);
  s.returnHome = null;
  s.phase = 'idle';
  const pending = new Map(), writes = [];
  let timerId = 0;
  const window = { SLOTGRID: grid, ReactNativeWebView: { postMessage(raw) {
    const request = JSON.parse(raw);
    if (request.kind !== 'rpc') return;
    if (request.method === 'syncUiSnapshot') writes.push(request.params.snapshot);
    const data = request.method === 'bootstrap' ? { uiSnapshot: snapshot } : {};
    queueMicrotask(() => window.__SLOTGRID_ON_NATIVE__({ kind: 'rpc-result', id: request.id, ok: true, data }));
  } } };
  runInNewContext(nativeBridge, {
    window, Date: Clock,
    document: { documentElement: { dataset: {} }, querySelector: () => null },
    setTimeout(callback, ms) { pending.set(++timerId, { callback, ms }); return timerId; },
    clearTimeout(id) { pending.delete(id); },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.phase, 'travel');
  assert.equal(grid.trip().stops.length, 0);
  assert.equal(grid.trip().destination, 'home');
  grid.native.handlingSample = { stopId: 'old' };
  window.__SLOTGRID_ON_NATIVE__({ kind: 'event', name: 'state-sync', payload: { restored: true, sequence: 1 } });
  assert.equal(s.phase, 'idle');
  assert.equal(grid.native.handlingSample, null);
  const sync = [...pending.values()].find(timer => timer.ms === 260);
  assert.ok(sync);
  sync.callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.at(-1).returnHome, null);
  assert.equal(writes.at(-1).manualPositionAt, null);
});
