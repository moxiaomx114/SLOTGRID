import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { applyDayOverridesToCourses } from '../domain/slots-v2.ts';

const bridge = readFileSync(new URL('../../../web_workbench/slotgrid/js/native-bridge.js', import.meta.url), 'utf8');
const date = '2026-09-07';
const courseKey = 'Calculus|1|480';
const course = {
  id: 'calculus-d1', title: 'Calculus', weekdays: [1], time: 480, end_time: 525,
  place: 'North Hall', valid_from: date, valid_to: date, delivery: 'offline',
};

function loadBridge() {
  const grid = {
    actions: {}, views: {},
    state: { campus: { id: 'north', nodes: [], manualCourses: [] }, overrides: {} },
    courseRows() { return this.state.campus.manualCourses; },
    matchCampusNode: (place) => place === 'South Hall' ? { id: 'south-hall', name: place } : null,
    time: (minutes) => [Math.floor(minutes / 60), minutes % 60].map((part) => String(part).padStart(2, '0')).join(':'),
    render() {},
  };
  const requests = [];
  const window = { SLOTGRID: grid, ReactNativeWebView: { postMessage: (raw) => requests.push(JSON.parse(raw)) } };
  const document = { documentElement: { dataset: {} }, querySelector: () => null };
  runInNewContext(bridge, { window, document, setTimeout() {}, clearTimeout() {} });
  function receive(message) {
    window.__SLOTGRID_ON_NATIVE__(JSON.stringify(message));
  }
  function sync(payload) {
    receive({ kind: 'event', name: 'state-sync', payload: { activeCampusId: 'north', ...payload } });
  }
  return { grid, requests, receive, sync };
}

test('state-sync applies the same campus override as native, including clearing it', () => {
  const { grid, sync } = loadBridge();
  const key = date + '|' + course.id;
  const base = { date, courseKey, updatedAt: date + 'T10:00:00Z' };
  const room = { ...base, campusId: 'north', kind: 'room_change', newPlace: 'South Hall', newRoom: '204' };
  const legacy = { ...base, kind: 'cancel', updatedAt: date + 'T11:00:00Z' };
  const otherCampus = { ...base, campusId: 'south', kind: 'online' };
  sync({ courseCatalog: [course], dayOverrides: [room, otherCampus, legacy] });
  assert.equal(grid.state.overrides[key]?.nodeId, 'south-hall');
  assert.equal(grid.state.overrides[key]?.room, '204');
  assert.equal(applyDayOverridesToCourses([course], date, [room, legacy])[0]?.place, 'South Hall');

  sync({ dayOverrides: [{ ...room, kind: 'online' }] });
  assert.equal(grid.state.overrides[key]?.delivery, 'online');
  sync({ dayOverrides: [{ ...room, kind: 'cancel' }] });
  assert.equal(grid.state.overrides[key]?.cancelled, true);
  sync({ activeCampusId: 'south', courseCatalog: [], dayOverrides: [] });
  assert.equal(grid.state.overrides[key]?.cancelled, true);
  assert.equal(grid.state.campus.manualCourses.length, 1);
  sync({ dayOverrides: [] });
  assert.equal(grid.state.overrides[key], undefined);
});

test('calendar override writes carry their source campus, date and course key', async () => {
  const { grid, receive, requests } = loadBridge();
  const base = { targetCampusId: 'north', date, courseKey };
  for (const [kind, method] of [['online', 'upsertDayOverride'], [null, 'clearDayOverride']]) {
    const pending = grid.onDayOverrideChanged({ ...base, kind });
    await Promise.resolve();
    const request = requests.at(-1);
    assert.equal(request.method, method);
    assert.deepEqual(request.params, { ...base, kind });
    receive({ kind: 'rpc-result', id: request.id, ok: true, data: { saved: true } });
    assert.equal((await pending).saved, true);
  }
});

test('calendar sync expands multi-day courses without nesting weekday suffixes', () => {
  const { grid, sync } = loadBridge();
  sync({ courseCatalog: [{ ...course, weekdays: [1, 3] }] });
  assert.deepEqual(Array.from(grid.state.campus.manualCourses, (item) => item.id), ['calculus-d1', 'calculus-d3']);
});
