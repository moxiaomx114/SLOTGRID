import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_CAMPUS_PROFILES_V2, BUILDING_SIZE_PRESETS,
  addBuildingToCampus, updateBuildingInCampus, moveBuildingInCampus, removeBuildingFromCampus,
  estimateWalkMinutesByCoords, toggleEdgeBetweenNodes, setEdgeAttr, setEdgeWalkMin,
  importCampusV2ShareJson, exportCampusV2ShareJson, resolveCampusV2ToPlannerEdges, computeShortestPathV2,
} from './campus-v2.ts';
import { DEFAULT_MOBILITY_PROFILES } from './contracts.ts';
import { plan } from './planner.ts';

const [jlu, thu, blank] = DEFAULT_CAMPUS_PROFILES_V2;
const walk = DEFAULT_MOBILITY_PROFILES.find(profile => profile.id === 'walk');
const bike = DEFAULT_MOBILITY_PROFILES.find(profile => profile.id === 'bike');
const stepFree = { ...walk, allowStairs: false };

test('campus presets include V4 layouts, road topology, valid defaults and ordered periods', () => {
  assert.deepEqual(DEFAULT_CAMPUS_PROFILES_V2.map(c => [c.id, c.nodes.length, c.edges.length]), [
    ['jlu_south', 6, 8], ['thu_main', 5, 6], ['custom_blank', 2, 1],
  ]);
  assert.deepEqual(jlu.nodes.map(n => [n.kind, n.x, n.y, n.w, n.d, n.h]), [
    ['dorm', 56, 174, 21, 14, 24], ['depot', 148, 140, 20, 12, 12],
    ['canteen', 136, 58, 25, 18, 16], ['teaching', 244, 66, 27, 15, 32],
    ['teaching', 256, 158, 19, 16, 24], ['library', 332, 108, 23, 18, 29],
  ]);
  assert.deepEqual(thu.nodes.map(n => [n.id, n.x, n.y]), [
    ['zijing', 68, 98], ['sixth', 263, 156], ['taoli', 183, 68], ['tmall', 116, 179], ['thu-lib', 317, 83],
  ]);
  assert.deepEqual(blank.nodes.map(n => [n.id, n.x, n.y]), [['home', 91, 157], ['main', 258, 95]]);
  assert.deepEqual(jlu.periodSchedule.periods.slice(8).map(period => period.startTime), ['18:30', '19:20', '20:10', '21:00']);
  for (const campus of DEFAULT_CAMPUS_PROFILES_V2) {
    const ids = new Set(campus.nodes.map(n => n.id));
    assert.ok(ids.has(campus.defaultStartNodeId) && ids.has(campus.defaultGoalNodeId));
    for (const edge of campus.edges) assert.ok(ids.has(edge.from) && ids.has(edge.to));
    const periods = campus.periodSchedule.periods;
    assert.ok(periods.length > 0);
    for (const [i, p] of periods.entries()) {
      assert.ok(p.startTime < p.endTime);
      if (i > 0) assert.ok(periods[i - 1].endTime <= p.startTime);
    }
  }
});

test('new buildings get the next code, selected dimensions and two nearest walking links', () => {
  assert.deepEqual(Object.keys(BUILDING_SIZE_PRESETS).sort(), ['L', 'M', 'S']);
  const input = { name: '新馆', kind: 'library', x: 146, y: 140, sizePreset: 'S' };
  const added = addBuildingToCampus(jlu, input, { autoConnectNearest: 2 });
  const node = added.nodes.at(-1);
  assert.equal(node.code, 'LB-01');
  const links = added.edges.filter(e => e.from === node.id || e.to === node.id);
  const neighbors = links.map(e => e.from === node.id ? e.to : e.from);
  assert.deepEqual(neighbors.sort(), ['cainiao', 'canteen']);
  for (const edge of links) {
    const other = added.nodes.find(n => n.id === (edge.from === node.id ? edge.to : edge.from));
    assert.equal(edge.walkMin, 5);
    assert.equal(edge.walkMin, estimateWalkMinutesByCoords(node, other));
    assert.equal(edge.manualWalk, false);
  }
  const larger = addBuildingToCampus(jlu, { ...input, sizePreset: 'L' }).nodes.at(-1);
  assert.ok(larger.w > node.w && larger.d > node.d && larger.h > node.h);
  const edited = updateBuildingInCampus(added, node.id, { name: '新图书馆', aliases: ['新馆'] });
  assert.equal(edited.nodes.at(-1).name, '新图书馆');
  assert.equal(added.nodes.at(-1).name, '新馆');
  assert.deepEqual(edited.nodes.at(-1).aliases, ['新馆']);
  assert.equal(addBuildingToCampus(edited, { ...input, name: '二馆' }).nodes.at(-1).code, 'LB-02');
  const removed = removeBuildingFromCampus(edited, node.id);
  assert.deepEqual(removed.nodes, jlu.nodes);
  assert.deepEqual(removed.edges, jlu.edges);
});

test('drag clamps both axes and leaves every existing road estimate unchanged', () => {
  const moved = moveBuildingInCampus(jlu, 'yifu', -50, 900);
  const node = moved.nodes.find(n => n.id === 'yifu');
  assert.deepEqual([node.x, node.y], [24, 196]);
  assert.notDeepEqual(node, jlu.nodes.find(n => n.id === 'yifu'));
  assert.deepEqual(moved.edges, jlu.edges);
  const reversed = moveBuildingInCampus(moved, node.id, 500, -100).nodes.find(n => n.id === node.id);
  assert.deepEqual([reversed.x, reversed.y], [376, 24]);
  assert.equal(estimateWalkMinutesByCoords(node, node), 5);
  assert.equal(estimateWalkMinutesByCoords({ x: 0, y: 0 }, { x: 1000, y: 1000 }), 5);
});

test('moving a building preserves manually measured road minutes', () => {
  const measured = { ...blank.edges[0], walkMin: 3.5, bikeMin: 1.2, manualWalk: true };
  const campus = { ...blank, edges: [measured] };
  const moved = moveBuildingInCampus(campus, 'home', 200, 190);
  assert.deepEqual(moved.edges[0], measured);
});

test('moving a building never changes measured or baseline road minutes', () => {
  const moved = moveBuildingInCampus(jlu, 'yifu', 120, 120);
  assert.deepEqual(moved.edges, jlu.edges);
  assert.deepEqual(moved.nodes.find(node => node.id === 'yifu'), { ...jlu.nodes.find(node => node.id === 'yifu'), x: 120, y: 120 });
});

test('roads toggle in either direction and node removal repairs default references', () => {
  const disconnected = toggleEdgeBetweenNodes(blank, 'main', 'home', 'normal');
  assert.equal(disconnected.edges.length, 0);
  const joined = toggleEdgeBetweenNodes(disconnected, 'home', 'main', 'stairs');
  const [edge] = joined.edges;
  assert.equal(edge.attr, 'stairs');
  const edited = setEdgeWalkMin(setEdgeAttr(joined, edge.id, 'blocked'), edge.id, 11);
  assert.deepEqual(edited.edges[0], { ...edge, attr: 'blocked', walkMin: 11, bikeMin: 3.9, manualWalk: true });
  const withoutStart = removeBuildingFromCampus(edited, 'home');
  assert.equal(withoutStart.defaultStartNodeId, 'main');
  assert.equal(withoutStart.edges.length, 0);
});

test('manual campus road time accepts half minutes and exports the lock marker', () => {
  const exportable = { ...blank, nodes: blank.nodes.map(node => ({ ...node, kind: 'teaching' })) };
  const measured = setEdgeWalkMin(exportable, 'b1', 2.5);
  assert.equal(measured.edges[0].walkMin, 2.5);
  assert.equal(measured.edges[0].bikeMin, .9);
  assert.equal(measured.edges[0].manualWalk, true);
  const restored = importCampusV2ShareJson(exportCampusV2ShareJson(measured));
  assert.equal(restored.edges[0].manualWalk, true);
  assert.equal(restored.edges[0].walkMin, 2.5);
});

test('campus sharing round-trips segmented schedule metadata and validates optional fields', () => {
  const schedule = {
    ...jlu.periodSchedule,
    morningCount: 5,
    afternoonCount: 4,
    eveningCount: 3,
    winterOffsetMin: 20,
  };
  const campus = { ...jlu, periodSchedule: schedule };
  const shared = importCampusV2ShareJson(exportCampusV2ShareJson(campus));
  assert.deepEqual(shared.periodSchedule, schedule);

  for (const [field, value] of [['morningCount', -1], ['afternoonCount', 1.5], ['eveningCount', -2], ['winterOffsetMin', 91]]) {
    const invalid = JSON.parse(exportCampusV2ShareJson(campus));
    invalid.periodSchedule[field] = value;
    assert.throws(() => importCampusV2ShareJson(JSON.stringify(invalid)));
  }
});

test('public sharing removes dorms, private aliases, roads and both default references', () => {
  const campus = { ...jlu, defaultGoalNodeId: 'dorm' };
  const json = exportCampusV2ShareJson(campus);
  for (const privateValue of ['"dorm"', '宿舍南苑', '寝室', '林荫主道', '南环路']) {
    assert.ok(!json.includes(privateValue), privateValue);
  }
  const shared = importCampusV2ShareJson(json);
  assert.deepEqual(shared.nodes, jlu.nodes.filter(n => n.kind !== 'dorm'));
  assert.deepEqual(shared.edges, jlu.edges.filter(e => e.from !== 'dorm' && e.to !== 'dorm'));
  assert.deepEqual(shared.periodSchedule, jlu.periodSchedule);
  assert.equal(shared.defaultStartNodeId, '');
  assert.equal(shared.defaultGoalNodeId, '');
  const onlyDorm = removeBuildingFromCampus(blank, 'main');
  const empty = importCampusV2ShareJson(exportCampusV2ShareJson(onlyDorm));
  assert.deepEqual([empty.nodes, empty.edges, empty.defaultStartNodeId, empty.defaultGoalNodeId], [[], [], '', '']);
});

test('share import rejects malformed node, edge, reference and period fields', () => {
  const raw = exportCampusV2ShareJson(jlu);
  for (const mutate of [
    c => { delete c.short; },
    c => { c.nodes[0].kind = 'other'; },
    c => { c.nodes[0].x = -1; },
    c => { c.nodes[0].h = 0; },
    c => { c.nodes[0].aliases = [3]; },
    c => { c.nodes[0].queueBuckets = { normal: -1, lunch: 1, evening: 2 }; },
    c => { c.nodes[1].id = c.nodes[0].id; },
    c => { c.nodes[1].name = c.nodes[0].name; },
    c => { c.edges[0].attr = 'car'; },
    c => { c.edges[0].walkMin = 0; },
    c => { c.edges[0].to = 'missing'; },
    c => { c.edges[0].to = c.edges[0].from; },
    c => { c.edges[1].id = c.edges[0].id; },
    c => { c.defaultGoalNodeId = 'missing'; },
    c => { c.periodSchedule.periods[0].startTime = '29:61'; },
  ]) {
    const invalid = JSON.parse(raw);
    mutate(invalid);
    assert.throws(() => importCampusV2ShareJson(JSON.stringify(invalid)), String(mutate));
  }
  assert.throws(() => importCampusV2ShareJson('{'));
});

test('step-free and closed roads agree between ID paths and the name-based planner', () => {
  const path = mobility => computeShortestPathV2(jlu, 'yifu', 'lisiguang', mobility);
  assert.deepEqual(path(walk), { nodeIds: ['yifu', 'lisiguang'], minutes: 5 });
  assert.deepEqual(path(stepFree), { nodeIds: ['yifu', 'lib', 'lisiguang'], minutes: 9 });
  for (const mobility of [walk, stepFree, bike]) {
    const edges = resolveCampusV2ToPlannerEdges(jlu, mobility);
    const result = plan({ start: '逸夫教学楼', goal: '李四光教学楼', now: 600, deadline: 660, edges, tasks: [] });
    assert.equal(result.arrival, 600 + path(mobility).minutes);
  }
  const closed = setEdgeAttr(jlu, 'e4', 'blocked');
  for (const extra of [['e6'], new Set(['e6'])]) {
    assert.equal(computeShortestPathV2(closed, 'lisiguang', 'yifu', stepFree, extra), null);
    const edges = resolveCampusV2ToPlannerEdges(closed, stepFree, extra);
    assert.ok(!edges.some(([a, b]) => [a, b].includes('李四光教学楼')));
  }
  assert.deepEqual(computeShortestPathV2(blank, 'home', 'home', walk), { nodeIds: ['home'], minutes: 0 });
  assert.equal(computeShortestPathV2(blank, 'absent', 'absent', walk), null);
});

test('one to three minute links keep walking time for every mobility', () => {
  for (const minutes of [1, 2, 3]) {
    const campus = setEdgeWalkMin(blank, 'b1', minutes);
    for (const mobility of DEFAULT_MOBILITY_PROFILES) {
      assert.equal(computeShortestPathV2(campus, 'main', 'home', mobility).minutes, minutes);
      assert.deepEqual(resolveCampusV2ToPlannerEdges(campus, mobility), [['宿舍起点', '主教学楼', minutes]]);
    }
  }
});
