import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const scripts = ['profiles.js', 'topology.js', 'views/slots.js', 'views/trip.js', 'views/plan.js', 'views/map-editor.js'].map((path) => [
  path, readFileSync(new URL('../../../web_workbench/slotgrid/js/' + path, import.meta.url), 'utf8'),
]);

class Sunday extends Date {
  constructor(...args) { super(...(args.length ? args : [2026, 11, 13, 10])); }
}

function loadGrid() {
  const school = { day: 7, start: '08:00', end: '09:00', nodeId: 'school', room: '101' };
  const campus = {
    id: 'test', origin: 'home', name: 'Campus', school: 'School',
    nodes: ['home', 'school', 'food', 'library'].map((id, i) => ({ id, name: id, x: 40 + i * 75, y: 70 + i * 30 })),
    edges: ['home', 'food', 'library'].map((from) => ({ id: from, from, to: 'school', walkMin: 5, bikeMin: 2 })),
    manualCourses: [
      { ...school, id: 'morning', name: 'Morning' },
      { ...school, id: 'review', name: 'Review', start: '11:00', end: '12:00', nodeId: 'food' },
      { ...school, id: 'later', name: 'Later', start: '14:00', end: '15:00', nodeId: 'library' },
      { ...school, id: 'online', name: 'Online', delivery: 'online' },
      { ...school, id: 'cancelled', name: 'Cancelled', cancelled: true },
      { ...school, id: 'tomorrow', day: 1, name: 'Tomorrow', validFrom: '2026-12-14', validTo: '2026-12-14' },
    ],
  };
  const grid = {
    data: { CAMPUS_PRESETS: {}, ACTIVE_TRIP: {} }, actions: {}, views: {},
    minutes: (value) => value.split(':').reduce((h, m) => Number(h) * 60 + Number(m)),
    time: (value) => [Math.floor(value / 60), value % 60].map((part) => String(part).padStart(2, '0')).join(':'),
    esc: String, icon: () => '',
    btn: (action, label, value = '') => '<button data-action="'+action+'" data-value="'+value+'">'+label+'</button>',
    segment: () => '', heading: () => '', primary: () => '', normalizeLunchTimes: () => ({ validRange: false }),
    goto: (page) => { grid.state.page = page; }, render() {},
    state: {
      campus, position: 'school', weekDay: 1, viewWeek: 16, closed: [], overrides: {}, omit: [],
      page: 'trip', phase: 'idle', mapRouteView: 'leg', dayRouteTarget: 'selected', mapScope: 'today',
      modes: [{ id: 'walk', speedKmh: 4.8 }, { id: 'bike', speedKmh: 13.5 }],
      routeOrderCampusId: campus.id, routeLegModes: { 'school->food': 'bike' },
      placed: [
        { id: 'meal', eventId: 'meal', date: '2026-12-13', start: 570, duration: 60, status: 'placed' },
        { id: 'done', eventId: 'study', date: '2026-12-13', start: 800, duration: 20, status: 'done' },
        { id: 'bumped', eventId: 'study', date: '2026-12-13', start: 760, duration: 20, status: 'bumped' },
        { id: 'tomorrow-block', eventId: 'study', date: '2026-12-14', start: 630, duration: 30, status: 'placed' },
      ],
      events: [{ id: 'meal', title: 'Meal', type: 'cycle', nodeId: 'food' },
        { id: 'study', title: 'Study', type: 'ddl', nodeId: 'library' }],
      quiet: ['22:00', '06:30'], lunch: ['12:00', '13:15'],
    },
  };
  const document = { addEventListener() {} };
  for (const [filename, code] of scripts) {
    runInNewContext(code, { window: { SLOTGRID: grid }, document, Date: Sunday }, { filename });
  }
  grid.periods = () => [];
  grid.scheduleSettings = () => ({ firstMonday: '2026-08-31' });
  return grid;
}

test('today merges mapped courses and placed blocks and advances the active focus', () => {
  const grid = loadGrid();
  const route = grid.dayItinerary('today');
  assert.deepEqual(Array.from(route.items, (item) => [item.kind, item.title, item.state]), [
    ['course', 'Morning', 'done'], ['block', 'Meal', 'active'], ['course', 'Review', 'upcoming'],
    ['block', 'Study', 'done'], ['course', 'Later', 'upcoming'],
  ]);
  assert.equal(route.origin, 'school');
  assert.equal(route.legs[1].modeId, 'bike');
  assert.equal(route.legs[1].steps[0].to, 'food');
  assert.equal(route.legs[2].duration, 0);
  assert.equal(route.legs[2].steps.length, 0);
  grid.nowMinutes = () => 635;
  assert.equal(grid.dayItinerary('today').items[2].state, 'active');
});

test('tomorrow advances the term week and keeps every item upcoming', () => {
  const grid = loadGrid();
  const route = grid.dayItinerary('tomorrow');
  assert.deepEqual([route.week, route.day, route.isoDate, route.origin], [16, 1, '2026-12-14', 'home']);
  assert.deepEqual(Array.from(route.items, (item) => item.state), ['upcoming', 'upcoming']);
  assert.deepEqual(Array.from(route.legs, (leg) => leg.state), ['upcoming', 'upcoming']);
  assert.deepEqual([...grid.scheduleFocusNodeIds('today')].sort(), ['library', 'school']);
  assert.match(grid.mapScopeSwitch(), /周一日程/);
  grid.state.placed.pop();
  assert.equal(grid.dayItinerary().items.length, 1);
  grid.state.viewWeek = 14;
  grid.state.weekDay = 7;
  assert.equal(grid.dayItinerary().items.every((item) => item.state === 'done'), true);
});

test('the timetable opens its selected date and the Trip timeline drills down to the correct leg', () => {
  const grid = loadGrid();
  assert.equal(grid.actions['view-day-route'], undefined);
  grid.state.page = 'trip';
  grid.actions['map-route-view']('day');
  grid.actions['day-route-target']('selected');
  assert.deepEqual([grid.state.page, grid.state.mapRouteView, grid.state.dayRouteTarget, grid.state.mapOpen], ['trip', 'day', 'selected', true]);
  const html = grid.views.trip();
  assert.match(html, /day-leg is-upcoming/);
  assert.doesNotMatch(html, /current-head/);
  assert.match(html, /规划此段顺路/);
  grid.actions['plan-day-leg']('1');
  const { date, start, end } = grid.state.routeWindow;
  assert.deepEqual([grid.state.mapRouteView, date, start, end], ['leg', '2026-12-14', 540, 630]);
  assert.equal(grid.trip({ preview: true }).departFrom, 'school');
  assert.equal(grid.trip({ preview: true }).destination, 'library');
  assert.notEqual(grid.trip().destination, 'library');
});

test('quiet arrival text distinguishes clock time from remaining hours and minutes', () => {
  const grid = loadGrid();
  assert.equal(grid.standbyArrivalText(grid.standbyContext(1409), {}, {}), '夜间静默中 · 06:30 结束（剩 7h 01m）');
  assert.equal(grid.standbyArrivalText(grid.standbyContext(375), {}, {}, true), '夜间静默中 · 06:30 结束（剩 15 分）');
});

test('the Trip campus sandbox keeps both route controls inside its fold', () => {
  const grid = loadGrid();
  grid.setFold = (_, open) => assert.equal(open, grid.state.mapOpen);
  grid.persist = () => {};
  {
    grid.state.mapOpen = false;
    grid.state.mapView = 'iso';
    grid.state.mapRouteView = 'leg';
    const collapsed = grid.mapSection();
    assert.match(collapsed, /^<section class="accordion map-fold">/);
    assert.match(collapsed, /map-fold-status">本段动线/);
    assert.match(collapsed, /id="route-map-content" inert>/);
    grid.actions['map-toggle'](null, null, {});
    grid.actions['map-route-view']('day');
    grid.actions['day-route-target']('tomorrow');
    grid.actions['map-view']('graph');
    const expanded = grid.mapSection();
    assert.match(expanded, /^<section class="accordion map-fold is-open">/);
    assert.match(expanded, /class="accordion-body"><div class="map-route-chips"[^>]*aria-label="动线视图"[\s\S]*?aria-label="动线日期"[\s\S]*?class="map-view-switch"/);
    assert.match(expanded, /data-value="tomorrow" aria-pressed="true"/);
    assert.match(expanded, /class="transit-line"/);
    assert.match(grid.views.trip(), /class="transit-line"/);
    assert.match(grid.views.trip(), /规划此段顺路/);
    assert.doesNotMatch(grid.views.trip(), /class="day-timeline"/);
    assert.match(grid.map(true), /class="map-svg graph-view"/);
    assert.doesNotMatch(grid.map(true), /class="transit-line"/);
    grid.actions['map-toggle'](null, null, {});
    assert.match(grid.mapSection(), /map-fold-status">全日动线 · 明日/);
    assert.doesNotMatch(grid.views.trip(), /class="day-timeline"/);
  }
});
