import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildIsoBuildingGeometry, projectIso, projectPlanar, sortNodesByIsoDepth, unprojectIso, unprojectPlanar,
} from './map-projection.ts';
import { DEFAULT_CAMPUS_PROFILES_V2 } from './campus-v2.ts';

const kinds = ['teaching', 'dorm', 'library', 'canteen', 'depot'];

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-8, `expected ${expected}, received ${actual}`);
}

function bounds(faces) {
  const points = faces.flatMap(face => face.points);
  return {
    left: Math.min(...points.map(p => p.x)), right: Math.max(...points.map(p => p.x)),
    top: Math.min(...points.map(p => p.y)), bottom: Math.max(...points.map(p => p.y)),
  };
}

for (const [mode, project, unproject] of [
  ['isometric', projectIso, unprojectIso], ['planar', projectPlanar, unprojectPlanar],
]) {
  test(`${mode} ground projection round-trips editable coordinates with subpixel precision`, () => {
    for (const x of [24, 96.125, 200, 281.498, 376]) {
      for (const y of [24, 57.375, 110, 169.99, 196]) {
        const svg = project(x, y);
        const logical = unproject(svg.x, svg.y);
        close(logical.x, x);
        close(logical.y, y);
      }
    }
  });

  test(`${mode} ground fits the viewBox and both axes clamp outside the editable region`, () => {
    for (const x of [0, 400]) {
      for (const y of [0, 220]) {
        const svg = project(x, y);
        assert.ok(svg.x >= 0 && svg.x <= 380 && svg.y >= 0 && svg.y <= 240);
        assert.deepEqual(unproject(svg.x, svg.y), { x: x === 0 ? 24 : 376, y: y === 0 ? 24 : 196 });
      }
    }
    const beyond = project(100, -5000);
    const result = unproject(beyond.x, beyond.y);
    close(result.x, 100);
    assert.equal(result.y, 24);
  });
}

test('height projects upwards from its ground anchor and sort preserves equal-depth order and source data', () => {
  const ground = projectIso(110, 110);
  const roof = projectIso(110, 110, 18);
  assert.equal(ground.x, roof.x);
  assert.ok(roof.y < ground.y);
  const nodes = Object.freeze([
    { x: 120, y: 180, id: 'foreground' }, { x: 80, y: 80, id: 'tie-1' },
    { x: 70, y: 90, id: 'tie-2' }, { x: 96, y: 33, id: 'background' },
  ]);
  const sorted = sortNodesByIsoDepth(nodes);
  assert.deepEqual(sorted, [nodes[3], nodes[1], nodes[2], nodes[0]]);
  assert.deepEqual(nodes.map(n => n.id), ['foreground', 'tie-1', 'tie-2', 'background']);
});

test('five models form distinct polygon meshes even at equal dimensions', () => {
  const meshes = kinds.map(kind => buildIsoBuildingGeometry({ kind, x: 150, y: 120, w: 22, d: 13, h: 24 }));
  const shapes = meshes.map(mesh => JSON.stringify(mesh.map(f => f.points)));
  assert.equal(new Set(shapes).size, kinds.length);
  for (const mesh of meshes) {
    assert.ok(mesh.length > 3);
    for (const { points, fill } of mesh) {
      assert.match(fill, /^#[0-9A-Fa-f]{6}$/u);
      assert.ok(points.length >= 3);
      const twiceArea = points.reduce((sum, p, i) => {
        assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
        const q = points[(i + 1) % points.length];
        return sum + p.x * q.y - q.x * p.y;
      }, 0);
      assert.ok(Math.abs(twiceArea) > 1e-6);
    }
  }
});

test('model vertices follow the node position, and W, D and H independently change model bounds', () => {
  for (const kind of kinds) {
    const node = { kind, x: 144, y: 80, w: 19, d: 12, h: 21 };
    const mesh = buildIsoBuildingGeometry(node);
    const base = bounds(mesh);
    for (const dim of ['w', 'd']) {
      const wider = bounds(buildIsoBuildingGeometry({ ...node, [dim]: node[dim] + 4 }));
      assert.ok(wider.right - wider.left > base.right - base.left);
    }
    const taller = bounds(buildIsoBuildingGeometry({ ...node, h: node.h + 4 }));
    assert.ok(taller.top < base.top);
    close(taller.left, base.left);
    close(taller.right, base.right);

    const shifted = { ...node, x: node.x + 42, y: node.y - 20 };
    const start = projectIso(node.x, node.y);
    const end = projectIso(shifted.x, shifted.y);
    const translated = buildIsoBuildingGeometry(shifted);
    for (const [index, face] of mesh.entries()) {
      for (const [i, p] of face.points.entries()) {
        close(translated[index].points[i].x - p.x, end.x - start.x);
        close(translated[index].points[i].y - p.y, end.y - start.y);
      }
    }
  }
});

test('built-in models and maximum-sized buildings at all editable corners fit the map', () => {
  const nodes = DEFAULT_CAMPUS_PROFILES_V2.flatMap(campus => campus.nodes);
  for (const kind of kinds) {
    for (const x of [24, 376]) {
      for (const y of [24, 196]) nodes.push({ kind, x, y, w: 32, d: 23, h: 38 });
    }
  }
  for (const node of nodes) {
    const b = bounds(buildIsoBuildingGeometry(node));
    assert.ok(b.left >= 0 && b.right <= 380 && b.top >= 0 && b.bottom <= 240, node.kind);
  }
});
