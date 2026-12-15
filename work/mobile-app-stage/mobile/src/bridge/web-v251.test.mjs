import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { findCampusPosition } from './slotgrid-bridge.ts';

const document = { addEventListener() {} };
function load(files, state, testDocument = document) {
  const grid = { state, data: {}, views: {}, actions: {}, esc: String, toast() {}, render() {}, markMotion() {} };
  for (const file of files) {
    const source = readFileSync(new URL('../../../web_workbench/slotgrid/js/' + file, import.meta.url), 'utf8');
    runInNewContext(source, { window: { SLOTGRID: grid }, document: testDocument }, { filename: file });
  }
  return grid;
}

test('changing an event note preserves its explicit route exclusion', () => {
  const event = { id: 'one', type: 'errand', campusId: 'a', nodeId: 'x' };
  const grid = load(['profiles.js'], { campus: { id: 'a', nodes: [{ id: 'x' }, { id: 'y' }] }, routeExcludedEventIds: ['one'] });
  grid.updateEventRouteIntent(event, { ...event, note: 'updated' });
  assert.deepEqual([...grid.state.routeExcludedEventIds], ['one']);
  grid.updateEventRouteIntent(event, { ...event, nodeId: 'y' });
  assert.deepEqual([...grid.state.routeExcludedEventIds], []);
  assert.deepEqual([...grid.state.routeIncludedEventIds], ['one']);
});

test('editor and native import use the same inset and footprint constraints', () => {
  const grid = load(['topology.js'], {});
  const occupied = [{ id: 'old', x: 170, y: 90, w: 23, d: 14 }];
  const footprint = { w: 23, d: 14 };
  const preferred = { x: 170, y: 90 };
  const native = findCampusPosition(footprint, occupied, preferred);
  const web = grid.findCampusPosition(footprint, occupied, preferred);
  assert.deepEqual({ ...web }, native);
  assert.ok(grid.fitsCampusPlate({ ...footprint, ...native }));
  assert.ok(!grid.campusBasesOverlap({ ...footprint, ...native }, occupied[0]));
  assert.equal(findCampusPosition({ w: 500, d: 500 }, occupied, preferred), null);
  const arranged = grid.organizeCampusNodes([...occupied, { ...occupied[0], id: 'new' }]);
  assert.deepEqual(Array.from(arranged, node => node.id), ['old', 'new']);
  assert.ok(!grid.campusBasesOverlap(...arranged));
});

test('isometric roads keep a 2:1 slope on each leg and collapse zero-length segments', () => {
  const grid = load(['topology.js'], {});
  const points = grid.isoRoad({ x: 108, y: 62 }, { x: 260, y: 116 });
  for (let i=1; i<points.length; i++) {
    assert.equal(Math.abs(points[i][0]-points[i-1][0]), 2*Math.abs(points[i][1]-points[i-1][1]));
  }
  assert.equal(grid.isoRoad({ x: 108, y: 62 }, { x: 108, y: 62 }).length, 1);
});

const DATE = '2026-12-10';

function loadBridge(state) {
  const requests = [];
  const grid = { state, actions: {}, views: {}, native: null, render() {}, close() {}, toast() {},
    refreshAfterChange() {}, removeEventReferences() {}, allCampuses: () => [],
    weekDayFromIso: () => ({ week: 14, day: 4 }) };
  const window = { SLOTGRID: grid, ReactNativeWebView: { postMessage: raw => requests.push(JSON.parse(raw)) } };
  const source = readFileSync(new URL('../../../web_workbench/slotgrid/js/native-bridge.js', import.meta.url), 'utf8');
  runInNewContext(source, { window, document: { documentElement: { dataset: {} } },
    setTimeout: () => 0, clearTimeout() {} });
  grid.native.ready = true;
  grid.render = () => {};
  return {
    grid,
    push(sequence, payload) { window.__SLOTGRID_ON_NATIVE__({ kind: 'event', name: 'state-sync', payload: { sequence, ...payload } }); },
    async take(method) {
      await new Promise(resolve => setImmediate(resolve));
      const index = requests.findIndex(request => request.method === method);
      assert.ok(index >= 0, 'expected RPC: ' + method);
      return requests.splice(index, 1)[0];
    },
    reply(request, data, ok = true) {
      window.__SLOTGRID_ON_NATIVE__({ kind: 'rpc-result', id: request.id, ok, data, error: 'write failed' });
    },
  };
}

test('a pending date edit survives an earlier snapshot and only the latest reply can change it', async () => {
  const initial = { id: 'a', eventId: 'event', campusId: 'campus', date: DATE, start: 600, duration: 20 };
  const state = { campus: { id: 'campus' }, placed: [initial] };
  const bridge = loadBridge(state);
  const firstWrite = bridge.grid.onDateBlocksChanged(DATE);
  const first = await bridge.take('syncDateBlocks');
  state.placed = [];
  const secondWrite = bridge.grid.onDateBlocksChanged(DATE);
  bridge.push(1, { scheduledBlocks: first.params.blocks });
  assert.equal(state.placed.length, 0);
  bridge.reply(first, { ...first.params, campusId: 'campus', blocks: first.params.blocks });
  await firstWrite;
  const second = await bridge.take('syncDateBlocks');
  assert.ok(second.params.version > first.params.version);
  assert.equal(second.params.expectedCampusId, 'campus');
  bridge.reply(second, { ...second.params, campusId: 'campus', blocks: [] });
  await secondWrite;
  bridge.push(3, { scheduledBlocks: [] });
  bridge.push(2, { scheduledBlocks: first.params.blocks });
  assert.equal(state.placed.length, 0);
});

test('a failed date write rereads the authoritative campus and allows a new edit', async () => {
  const state = { campus: { id: 'campus' }, placed: [] };
  const bridge = loadBridge(state);
  const failed = bridge.grid.onDateBlocksChanged(DATE);
  const first = await bridge.take('syncDateBlocks');
  bridge.reply(first, null, false);
  const reread = await bridge.take('readDateBlocks');
  assert.equal(reread.params.expectedCampusId, 'campus');
  const block = { id: 'saved', eventId: 'event', campusId: 'campus', date: DATE, startMin: 600, endMin: 620 };
  const otherCampus = { ...block, id: 'other', campusId: 'other-campus' };
  bridge.reply(reread, { campusId: 'campus', blocks: [block, otherCampus] });
  await failed;
  assert.deepEqual(Array.from(state.placed, item => item.id), ['saved']);
  const retry = bridge.grid.onDateBlocksChanged(DATE);
  const next = await bridge.take('syncDateBlocks');
  assert.ok(next.params.version > first.params.version);
  bridge.reply(next, { ...next.params, campusId: 'campus', blocks: [block] });
  await retry;
});

test('an older preferences push cannot reopen automatic class view after a confirmed toggle', () => {
  const state = { campus: { id: 'campus' }, autoClassView: false };
  const bridge = loadBridge(state);
  bridge.grid.onAutoClassViewChanged(false);
  bridge.push(1, { prefs: { autoClassView: true } });
  assert.equal(state.autoClassView, false);
  bridge.push(3, { prefs: { autoClassView: false } });
  bridge.push(2, { prefs: { autoClassView: true } });
  assert.equal(state.autoClassView, false);
});

test('the date guard detects a gap-only native correction and rejects older gap bindings', async () => {
  const state = { campus: { id: 'campus' }, placed: [
    { id: 'saved', eventId: 'event', campusId: 'campus', date: DATE, start: 600, duration: 20, gapId: 'initial' },
  ] };
  const bridge = loadBridge(state);
  const write = bridge.grid.onDateBlocksChanged(DATE);
  const request = await bridge.take('syncDateBlocks');
  const corrected = { ...request.params.blocks[0], gapId: 'corrected' };
  bridge.reply(request, { ...request.params, campusId: 'campus', blocks: [corrected] });
  await write;
  assert.equal(state.placed[0].gapId, 'corrected');
  bridge.push(1, { scheduledBlocks: request.params.blocks });
  assert.equal(state.placed[0].gapId, 'corrected');
});

test('legacy blocks without a campus inherit the saved event campus', () => {
  const active = { id: 'current', eventId: 'local', date: DATE, startMin: 600, endMin: 620 };
  const other = { ...active, id: 'other', eventId: 'remote' };
  const state = { campus: { id: 'campus' }, events: [{ id: 'local', campusId: 'campus' },
    { id: 'remote', campusId: 'other-campus' }], placed: [] };
  const bridge = loadBridge(state);
  bridge.push(1, { scheduledBlocks: [active, other] });
  assert.deepEqual(Array.from(state.placed, block => block.id), ['current']);
});

test('auto class respects the overlay and manual restore preserves trip state', () => {
  const state = { campus: { id: 'campus' }, page: 'trip', phase: 'idle',
    autoClassView: true, lastActiveDate: DATE, activeStopIds: ['stop'], queue: 4, drift: 2 };
  const overlay = { children: [{}] };
  const grid = load(['profiles.js', 'views/trip.js'], state, { ...document, querySelector: () => overlay });
  grid.localTodayIso = () => DATE;
  grid.nowMinutes = () => 600;
  grid.todayOfflineCourses = () => [];
  let course = { id: 'first' };
  grid.activeCourse = () => course;
  assert.equal(grid.syncLiveState(), false);
  overlay.children = [];
  state.dismissedClassKey = ['campus', DATE, course.id].join('|');
  assert.equal(grid.syncLiveState(), false);
  state.autoClassView = false;
  grid.actions['restore-class']();
  assert.equal(state.phase, 'class');
  assert.deepEqual(state.activeStopIds, ['stop']);
  assert.equal(state.queue, 4);
  assert.equal(state.drift, 2);
  state.phase = 'idle';
  state.autoClassView = true;
  course = { id: 'second' };
  assert.equal(grid.syncLiveState(), true);
  assert.equal(state.phase, 'class');
});
