import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const scripts = ['profiles.js', 'topology.js', 'views/slots.js', 'views/trip.js', 'views/map-editor.js'].map((path) => [
  path, readFileSync(new URL('../../../web_workbench/slotgrid/js/' + path, import.meta.url), 'utf8'),
]);

class Thursday extends Date {
  constructor(...args) { super(...(args.length ? args : [2026, 11, 10, 10])); }
}

const edge = (id, from, to, walkMin, extra = {}) => ({ id, from, to, walkMin, ...extra });

function loadGrid() {
  const nodes = Object.entries({
    home: '宿舍', a: '第一教学楼', b: '逸夫楼', x: '李四光教学楼', y: '李四光实验楼', lab: '403实验室',
  }).map(([id, name], i) => ({ id, name, code: 'N' + i, x: 45 + i * 54, y: 73 + i * 17 }));
  const campus = {
    id: 'campus', origin: 'home', name: '校区', school: '学校', nodes,
    edges: [edge('ax', 'a', 'x', 3), edge('xb', 'x', 'b', 4), edge('hy', 'home', 'y', 6)],
    manualCourses: [
      { id: 'old', day: 4, name: '早课', start: '08:00', end: '09:00', nodeId: 'y' },
      { id: 'next', day: 4, name: '专业课', start: '11:00', end: '12:00', nodeId: 'b' },
    ],
  };
  let sheet;
  const grid = {
    data: { CAMPUS_PRESETS: {}, ACTIVE_TRIP: {} }, actions: {}, views: {},
    esc: (value) => String(value ?? ''), minutes: (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3)),
    time: (min) => [Math.floor(min / 60), min % 60].map((part) => String(part).padStart(2, '0')).join(':'),
    btn: (action, label, value = '') => '<button data-action="'+action+'" data-value="'+value+'">'+label+'</button>',
    segment: () => '', sheet: (...args) => { sheet = args; }, lastSheet: () => sheet,
    render() {}, close() {}, persist() {}, toast() {}, fullMotion: () => false,
    normalizeLunchTimes: () => ({ validRange: false }),
    state: {
      campus, position: 'a', phase: 'idle', weekDay: 4, viewWeek: 15, closed: [], overrides: {},
      page: 'trip', mapScope: 'today', mapView: 'iso', mapRouteView: 'leg', routeOrderCampusId: campus.id,
      stop: 0, events: [], placed: [], omit: [], queue: 0, drift: 0, delay: 0,
      modes: [{ id: 'walk', speedKmh: 4.8 }, { id: 'bike', speedKmh: 13.5 }],
      quiet: ['22:00', '06:30'], lunch: ['12:00', '13:15'],
    },
  };
  const document = { addEventListener() {}, querySelector() { return null; } };
  for (const [filename, code] of scripts) {
    runInNewContext(code, { window: { SLOTGRID: grid }, document, Date: Thursday }, { filename });
  }
  grid.periods = () => [];
  grid.scheduleSettings = () => ({ firstMonday: '2026-08-31' });
  grid.state.viewWeek = grid.currentTermWeek();
  return grid;
}

test('direct travel borrows network time without drawing intermediate buildings and estimates across gaps', () => {
  const grid = loadGrid();
  const { edges } = grid.state.campus;
  edges.push(edge('rough', 'a', 'b', 20));
  assert.equal(grid.directLegEstimate('a', 'b').duration, 7);
  assert.deepEqual(Array.from(grid.buildRouteLeg('a', 'b', 0).steps, ({ from, to }) => [from, to]), [['a', 'b']]);
  edges.push(edge('measured', 'b', 'a', 9, { manualWalk: true }));
  assert.equal(grid.directLegEstimate('a', 'b').duration, 9);
  grid.state.closed.push('measured', 'ax', 'rough');
  assert.equal(grid.directLegEstimate('a', 'b').blocked, false);
  assert.ok(Number.isFinite(grid.directLegEstimate('a', 'b').duration));
  assert.equal(grid.directLegEstimate('a', 'lab').source, 'estimate');
  assert.equal(grid.directLegEstimate('missing', 'missing').duration, Infinity);
  grid.state.campus.manualCourses[1].nodeId = 'missing';
  assert.equal(grid.trip().destinationUnmapped, true);
  assert.equal(grid.route().duration, Infinity);
  assert.equal(grid.route().destinationUnmapped, true);
  assert.equal(grid.route().blockedAt, null);
  grid.state.mapView = 'graph';
  assert.match(grid.map(), /下节课待入图/);
  assert.doesNotMatch(grid.map(), /原地驻留|预计 .* 到达/);
});

test('Thursday session scope drops elapsed classes and keeps the archive only in the full day', () => {
  const grid = loadGrid();
  assert.deepEqual([...grid.computeVisibleNodeIds(grid.state.campus, grid.trip(), grid.route(), false, false, null)].sort(), ['a', 'b']);
  assert.match(grid.map(), /逸夫楼/);
  assert.doesNotMatch(grid.map(), /李四光教学楼|李四光实验楼/);
  assert.match(grid.map(false, grid.dayItinerary('today')), /李四光实验楼/);
  assert.match(grid.map(false, grid.dayItinerary('today')), /day-badge is-done[^>]*>[\s\S]*?✓/);
});

test('arrival silences cables and departure resumes from the completed stop', () => {
  const grid = loadGrid();
  const s = grid.state;
  s.events = [{ id: 'pickup', type: 'errand', nodeId: 'x', title: '取件', duration: 5 }];
  s.phase = 'travel';
  grid.freezeTripStops();
  assert.equal(grid.computeMapBeat(grid.trip(), grid.route()).beat, 'transit');
  assert.match(grid.map(), /wire-pill/);
  grid.actions.arrive();
  assert.equal(grid.computeMapBeat(grid.trip(), grid.route()).nodeId, 'x');
  assert.match(grid.map(), /resident-beacon/);
  assert.doesNotMatch(grid.map(), /class="wire"|wire-pill|current-head/);
  grid.actions.clear();
  assert.equal(grid.route().legs[0].key, 'x->b');
  assert.match(grid.map(), /wire-pill/);
  grid.actions.arrive();
  assert.match(grid.map(), /resident-beacon/);
  const between = grid.dayItinerary('today');
  const beat = grid.computeMapBeat(null, between, between);
  assert.deepEqual([beat.beat, beat.nodeId], ['resident', 'b']);
  assert.doesNotMatch(grid.map(false, between), /wire-pill/);
  grid.nowMinutes = () => 670;
  const liveDay = grid.dayItinerary('today');
  const liveBeat = grid.computeMapBeat(null, liveDay, liveDay);
  assert.deepEqual([liveBeat.beat, liveBeat.nodeId], ['resident', 'b']);
  assert.doesNotMatch(grid.map(false, liveDay), /class="wire"|wire-pill|current-head/);
  grid.nowMinutes = () => 750;
  const doneDay = grid.dayItinerary('today');
  assert.doesNotMatch(grid.map(false, doneDay), /class="wire"|wire-pill|current-head/);
  assert.equal(grid.computeMapBeat(null, doneDay, doneDay).nodeId, 'b');
  assert.equal(grid.route().isFreeErrand, true);
  assert.equal(grid.route().margin, null);
  s.focus = { nodeId: 'a', skipLocation: true, status: 'running' };
  s.phase = 'focus';
  assert.equal(grid.computeMapBeat(grid.trip(), grid.route()).nodeId, 'b');
});

test('trip and plan use the editable transit line while campus editor uses the planar map', () => {
  const grid = loadGrid();
  grid.state.mapView = 'graph';
  for (const page of ['trip', 'plan']) {
    grid.state.page = page;
    assert.match(grid.map(), /class="transit-line"/);
    assert.match(grid.map(), /data-action="leg-mode" data-value="a->b"/);
    assert.doesNotMatch(grid.map(), /undefined|NaN/);
  }
  grid.actions['leg-mode']('a->b');
  assert.match(grid.lastSheet()[2], /保存实测分钟/);
  assert.match(grid.lastSheet()[2], /该段通行方式/);
  assert.match(grid.mapViewSwitch(true), /2D 平面/);
  assert.match(grid.map(true), /class="map-svg graph-view"/);
  assert.match(grid.map(true), /data-action="editor-edge" data-value="hy"/);
  assert.doesNotMatch(grid.map(true), /transit-line/);
  grid.state.position = 'b';
  assert.match(grid.map(), /data-beat="resident"/);
  assert.doesNotMatch(grid.map(), /同楼直转 · 0 分/);
  grid.actions['leg-mode']('b->b');
  assert.match(grid.lastSheet()[2], /同楼直转 · 0 分/);
  const today = grid.dayItinerary('today');
  const future = grid.dayItinerary('tomorrow');
  assert.match(grid.map(false, today), /✓/);
  assert.match(grid.map(false, future), /当天没有已绑定楼宇的线下日程/);
  grid.state.campus.manualCourses.push({ id: 'future', day: 5, name: '后续课程', start: '11:00', end: '12:00', nodeId: 'a' });
  const preview = grid.map(false, grid.dayItinerary('tomorrow'));
  assert.match(preview, /行程预览/);
  assert.doesNotMatch(preview, /undefined|NaN|预计 .* 到达/);
  grid.nowMinutes = () => 670;
  const live = grid.map(false, grid.dayItinerary('today'));
  assert.match(live, /data-beat="resident"[\s\S]*?◉ 上课中/);
  assert.doesNotMatch(live, /undefined|NaN/);
  grid.state.mapView = 'iso';
  grid.state.campus.edges[0].manualWalk = true;
  grid.state.closed.push('xb');
  grid.state.mapScope = 'all';
  assert.match(grid.map(true), /measured subtle-calibrated/);
  assert.match(grid.map(true), /closed subtle-calibrated/);
  assert.doesNotMatch(grid.map(true), /data-action="editor-edge" data-value="hy"/);
  grid.editorState().tool = 'link';
  assert.match(grid.map(true), /data-action="editor-edge" data-value="hy"/);
});

test('node merge rebinds references and keeps room numbers and calibrated roads', () => {
  const grid = loadGrid();
  const s = grid.state;
  const source = grid.node('lab'), target = grid.node('x');
  source.aliases = ['实验室403'];
  target.aliases = ['李四光楼'];
  s.campus.origin = s.position = 'lab';
  const course = { nodeId: 'lab', room: '李四光教学楼 李四光教学楼 403实验室' };
  const override = { nodeId: 'lab', room: '205机房' };
  s.campus.manualCourses.push(course);
  s.overrides.move = override;
  s.events = [{ id: 'todo', nodeId: 'lab' }, { id: 'other', nodeId: 'lab', campusId: 'another' }];
  s.routeLegModes = { 'lab->a': 'bike', 'lab->x': 'walk' };
  s.campus.edges.push(edge('lab-a', 'lab', 'a', 11, { manualWalk: true }));
  const result = grid.mergeCampusNode('lab', 'x');
  assert.deepEqual(Array.from(target.aliases), ['李四光楼', '403实验室', '实验室403']);
  assert.deepEqual([course.nodeId, course.place, course.room, override.nodeId, override.room],
    ['x', target.name, '403实验室', 'x', '205机房']);
  assert.deepEqual([s.position, s.campus.origin, s.routeLegModes['x->a']], ['x', 'x', 'bike']);
  assert.equal(result.reboundEvents[0].placeName, target.name);
  assert.equal(s.events[1].nodeId, 'lab');
  assert.equal(grid.node('lab'), undefined);
  assert.equal(grid.directLegEstimate('x', 'a').duration, 11);
});

test('standalone rooms are flagged without misclassifying campus facilities', () => {
  const { isLikelyRoomName } = loadGrid();
  for (const name of ['403实验室', '205机房', '阶梯3', 'A102', 'B204', '三教201', '301室']) {
    assert.equal(isLikelyRoomName(name), true, name);
  }
  for (const name of ['北苑一', '南湖一食堂', '基础实验楼', '李四光教学楼', '逸夫楼', '第三教学楼', '菜鸟驿站', '图书馆', '体育馆']) {
    assert.equal(isLikelyRoomName(name), false, name);
  }
});

test('the native bridge saves the merge in order and refreshes mapper memory', async () => {
  const grid = loadGrid();
  const source = grid.node('lab');
  grid.state.campus.manualCourses[0].nodeId = source.id;
  grid.state.events = [{ id: 'todo', title: '取件', nodeId: source.id }];
  grid.reconcile = () => {};
  grid.syncCampusDisplay = () => {};
  const requests = [];
  const memory = { scope: 'MAPPER', topicKey: 'room_in_403实验室', text: '403实验室属于李四光教学楼，勿单独建楼' };
  const window = { SLOTGRID: grid, ReactNativeWebView: { postMessage(raw) {
    const request = JSON.parse(raw);
    if (request.kind !== 'rpc') return;
    requests.push(request);
    queueMicrotask(() => window.__SLOTGRID_ON_NATIVE__({
      kind: 'rpc-result', id: request.id, ok: request.method !== 'bootstrap',
      data: request.method === 'upsertL3Memory' ? { l3Memories: [memory], l3Budget: { count: 1 } } : {},
    }));
  } } };
  const bridge = readFileSync(new URL('../../../web_workbench/slotgrid/js/native-bridge.js', import.meta.url), 'utf8');
  runInNewContext(bridge, {
    window, document: { documentElement: { dataset: {} }, querySelector: () => null },
    setTimeout, clearTimeout,
  });
  grid.native.ready = true;
  assert.equal((await grid.onCampusNodeMerged(grid.mergeCampusNode(source.id, 'x'))).saved, true);
  const writes = requests.filter(request => ['syncUiSnapshot', 'upsertEvent', 'saveCourseCatalog', 'upsertL3Memory'].includes(request.method));
  assert.deepEqual(writes.map(request => request.method), ['syncUiSnapshot', 'upsertEvent', 'saveCourseCatalog', 'upsertL3Memory']);
  assert.ok(!writes[0].params.campus.nodes.some(node => node.id === source.id));
  assert.equal(writes[1].params.event.nodeId, 'x');
  assert.equal(writes[2].params.courses[0].room, '403实验室');
  assert.deepEqual(writes[3].params, memory);
  assert.equal(grid.native.l3Budget.count, 1);
});
