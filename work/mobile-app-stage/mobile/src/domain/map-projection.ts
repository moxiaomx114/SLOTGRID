import type { CampusNodeV2 } from './contracts.ts';

export type Point = { x: number; y: number };
type Building = Pick<CampusNodeV2, 'kind' | 'x' | 'y' | 'w' | 'd' | 'h'>;
type Face = { points: Point[]; fill: string };
type Vertex = [x: number, y: number, z: number];

// Logical ground is 400 × 220. Leave space above the ground for roofs in the 380 × 240 SVG.
const isoOrigin = { x: 190, y: 136 };
const isoHorizontal = 0.59;
const isoVertical = 0.29;
const elevation = 0.9;

export function projectIso(x: number, y: number, z = 0): Point {
  const dx = x - 200;
  const dy = y - 110;
  return {
    x: isoOrigin.x + (dx - dy) * isoHorizontal,
    y: isoOrigin.y + (dx + dy) * isoVertical - z * elevation,
  };
}

function editablePoint(x: number, y: number): Point {
  return { x: Math.max(24, Math.min(376, x)), y: Math.max(24, Math.min(196, y)) };
}

/** Unproject an SVG position onto the editable ground plane (z = 0). */
export function unprojectIso(sx: number, sy: number): Point {
  const difference = (sx - isoOrigin.x) / isoHorizontal;
  const sum = (sy - isoOrigin.y) / isoVertical;
  return editablePoint(200 + (sum + difference) / 2, 110 + (sum - difference) / 2);
}

export function projectPlanar(x: number, y: number): Point {
  return { x: x * 0.95, y: 10 + y };
}

export function unprojectPlanar(sx: number, sy: number): Point {
  return editablePoint(sx / 0.95, sy - 10);
}

export function sortNodesByIsoDepth<T extends Point>(nodes: readonly T[]): T[] {
  return [...nodes].sort((a, b) => (a.x + a.y) - (b.x + b.y));
}

const material = {
  concrete: '#B9C1B8',
  shadedConcrete: '#77817D',
  roof: '#E1E3D7',
  metal: '#9BAAA7',
  glass: '#385661',
  shadedGlass: '#30444B',
  skylight: '#82BCC2',
  door: '#475258',
  beacon: '#EAB85A',
};

/** Faces are in painter's order. Local vertices use fractions of each node's W/D/H. */
export function buildIsoBuildingGeometry(node: Building): Face[] {
  const faces: Face[] = [];
  function face(fill: string, ...vertices: Vertex[]) {
    faces.push({
      fill,
      points: vertices.map(([x, y, z]) => projectIso(node.x + x * node.w, node.y + y * node.d, z * node.h)),
    });
  }
  function front(y: number, x0: number, x1: number, z0: number, z1: number, fill: string) {
    face(fill, [x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]);
  }
  function side(x: number, y0: number, y1: number, z0: number, z1: number, fill: string) {
    face(fill, [x, y0, z0], [x, y1, z0], [x, y1, z1], [x, y0, z1]);
  }
  function block([x0, y0, z0]: Vertex, [x1, y1, z1]: Vertex, roof = material.roof) {
    front(y1, x0, x1, z0, z1, material.concrete);
    side(x1, y0, y1, z0, z1, material.shadedConcrete);
    face(roof, [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
  }

  switch (node.kind) {
    case 'teaching': {
      block([-1, -1, 0], [1, 1, 0.86]);
      for (const sill of [0.11, 0.36, 0.61]) {
        for (const jamb of [-0.86, -0.39, 0.08, 0.55]) {
          front(1, jamb, jamb + 0.29, sill, sill + 0.13, material.glass);
        }
        side(1, -0.78, -0.12, sill, sill + 0.13, material.shadedGlass);
        side(1, 0.13, 0.78, sill, sill + 0.13, material.shadedGlass);
      }
      block([-0.77, -0.64, 0.86], [-0.04, 0.18, 1.10], material.metal);
      break;
    }
    case 'dorm': {
      block([-1.24, -0.76, 0], [1.24, 0.76, 0.84]);
      for (const sill of [0.23, 0.57]) {
        front(0.76, -1.13, 1.13, sill, sill + 0.12, material.glass);
        side(1.24, -0.61, 0.61, sill, sill + 0.12, material.shadedGlass);
      }
      // The narrow stand and overhanging metal tank read as separate parts on the roof.
      block([0.38, -0.29, 0.84], [0.76, 0.19, 0.96], material.metal);
      block([0.25, -0.48, 0.96], [0.89, 0.38, 1.19], material.metal);
      break;
    }
    case 'library': {
      block([-1, -1, 0], [1, 1, 0.40]);
      front(1, -0.73, 0.73, 0.10, 0.29, material.glass);
      block([-0.86, -0.83, 0.40], [0.61, 0.58, 0.80]);
      front(0.58, -0.69, 0.45, 0.51, 0.70, material.glass);
      side(0.61, -0.66, 0.41, 0.51, 0.70, material.shadedGlass);
      // Raised glass lantern with a ridge parallel to the long wall.
      face(material.glass, [-0.65, -0.57, 0.80], [0.40, -0.57, 0.80], [0.40, -0.12, 1.06], [-0.65, -0.12, 1.06]);
      face(material.skylight, [-0.65, -0.12, 1.06], [0.40, -0.12, 1.06], [0.40, 0.33, 0.80], [-0.65, 0.33, 0.80]);
      face(material.shadedGlass, [0.40, -0.57, 0.80], [0.40, -0.12, 1.06], [0.40, 0.33, 0.80]);
      break;
    }
    case 'canteen': {
      block([-1.12, -0.96, 0], [1.12, 0.96, 0.61]);
      front(0.96, -0.96, 0.96, 0.20, 0.45, material.glass);
      // Three northlights span the kitchen. The upright glazing faces the short, shaded wall.
      for (let bay = 0; bay < 3; bay++) {
        const left = -1.12 + 2.24 * bay / 3;
        const right = -1.12 + 2.24 * (bay + 1) / 3;
        face(material.roof, [left, -0.96, 0.61], [right, -0.96, 1], [right, 0.96, 1], [left, 0.96, 0.61]);
        side(right, -0.96, 0.96, 0.61, 1, material.glass);
        face(material.metal, [left, 0.96, 0.61], [right, 0.96, 0.61], [right, 0.96, 1]);
      }
      break;
    }
    case 'depot': {
      block([-0.95, -0.86, 0], [0.95, 0.53, 0.75], material.metal);
      front(0.53, -0.72, 0.10, 0.12, 0.61, material.door);
      front(0.53, 0.29, 0.70, 0.12, 0.44, material.glass);
      block([-1, 0.53, 0], [1, 0.96, 0.13]);
      // A freestanding mast and diamond dispatch marker silhouette the loading shed.
      block([0.35, -0.38, 0.75], [0.45, -0.28, 1.24], material.door);
      face(material.beacon, [0.40, -0.28, 1.54], [0.69, -0.28, 1.24], [0.40, -0.28, 0.94], [0.11, -0.28, 1.24]);
      break;
    }
  }
  return faces;
}
