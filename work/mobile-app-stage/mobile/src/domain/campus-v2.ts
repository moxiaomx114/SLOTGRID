import type {
  BuildingKind,
  BuildingSizePreset,
  CampusEdgeV2,
  CampusNodeV2,
  CampusProfileV2,
  EdgeAttr,
  MobilityProfile,
} from './contracts.ts';
import { PERIOD_TEMPLATES, type PeriodSchedule } from './custom-campus.ts';

const DEFAULT_PERIOD_SCHEDULE: PeriodSchedule = {
  ...PERIOD_TEMPLATES[0],
  name: '08:00 · 12节',
};

/** 尺寸档位沿用校园地图编辑器中的模型缩放比例。 */
export const BUILDING_SIZE_PRESETS: Readonly<Record<BuildingSizePreset, number>> = {
  S: 0.75,
  M: 1,
  L: 1.24,
};

const BASE_BUILDING_DIMENSIONS: Record<BuildingKind, readonly [number, number, number]> = {
  teaching: [23, 14, 26],
  dorm: [21, 14, 26],
  library: [22, 16, 24],
  canteen: [23, 15, 14],
  depot: [19, 13, 13],
};

const DIMENSION_LIMITS = {
  w: [8, 32],
  d: [7, 23],
  h: [7, 38],
} as const;

export function presetDimensions(kind: BuildingKind, preset: BuildingSizePreset): Pick<CampusNodeV2, 'w' | 'd' | 'h'> {
  const base = BASE_BUILDING_DIMENSIONS[kind];
  const factor = BUILDING_SIZE_PRESETS[preset];
  return {
    w: clamp(Math.round(base[0] * factor), ...DIMENSION_LIMITS.w),
    d: clamp(Math.round(base[1] * factor), ...DIMENSION_LIMITS.d),
    h: clamp(Math.round(base[2] * factor), ...DIMENSION_LIMITS.h),
  };
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function clonePeriodSchedule(schedule: PeriodSchedule): PeriodSchedule {
  return { ...schedule, periods: schedule.periods.map((period) => ({ ...period })) };
}

function edgeIdFor(campus: CampusProfileV2, from: string, to: string): string {
  let id = `road-${from}-${to}`;
  while (campus.edges.some((edge) => edge.id === id)) id += '-1';
  return id;
}

function nextBuildingNumber(campus: CampusProfileV2): number {
  const greatestSuffix = Math.max(0, ...campus.nodes.map((node) => Number(node.code.match(/-(\d+)$/)?.[1]) || 0));
  let number = Math.max(campus.nodes.length + 1, greatestSuffix + 1, 1);
  while (campus.nodes.some((node) => node.id === `building-${number}`)) number += 1;
  return number;
}

function nextBuildingCode(campus: CampusProfileV2, kind: BuildingKind): string {
  const prefix = ({ teaching: 'ED', dorm: 'DM', library: 'LB', canteen: 'FD', depot: 'PK' } as const)[kind] ?? 'BL';
  let number = 1;
  while (campus.nodes.some((node) => node.code === `${prefix}-${String(number).padStart(2, '0')}`)) number += 1;
  return `${prefix}-${String(number).padStart(2, '0')}`;
}

function building(
  id: string,
  name: string,
  code: string,
  kind: BuildingKind,
  x: number,
  y: number,
  dimensions: readonly [number, number, number],
  open = '全天可达',
  peakQueue = '暂无记录',
  aliases: string[] = [],
): CampusNodeV2 {
  const [w, d, h] = dimensions;
  return { id, name, code, kind, x, y, w, d, h, open, peakQueue, aliases };
}

function road(id: string, from: string, to: string, walkMin: number, attr: EdgeAttr = 'normal', label = '校园道路'): CampusEdgeV2 {
  return { id, from, to, walkMin, attr, label };
}

function profile(
  id: string,
  school: string,
  name: string,
  short: string,
  defaultStartNodeId: string,
  defaultGoalNodeId: string,
  nodes: CampusNodeV2[],
  edges: CampusEdgeV2[],
): CampusProfileV2 {
  return {
    id, school, name, short, defaultStartNodeId, defaultGoalNodeId,
    nodes, edges, periodSchedule: clonePeriodSchedule(DEFAULT_PERIOD_SCHEDULE), builtin: true,
    updatedAt: '2026-12-07T00:00:00.000Z',
  };
}

/** 与 slotgrid-preview/js/mock-data.js 的三个 CAMPUS_PRESETS 保持同序、同节点和路网。 */
export const DEFAULT_CAMPUS_PROFILES_V2: CampusProfileV2[] = [
  profile('jlu_south', '吉林大学', '前卫南区', 'JLU-SOUTH', 'dorm', 'lisiguang', [
    building('dorm', '宿舍南苑', 'ND-01', 'dorm', 56, 174, [21, 14, 24], '00:00–24:00', '0m', ['寝室', '南苑']),
    building('cainiao', '菜鸟驿站', 'PK-02', 'depot', 148, 140, [20, 12, 12], '09:00–20:30', '午间 8m', ['驿站', '快递']),
    building('canteen', '萃文食堂', 'FD-03', 'canteen', 136, 58, [25, 18, 16], '06:30–21:00', '11:45 12m', ['食堂', '一食堂']),
    building('lisiguang', '李四光教学楼', 'ED-04', 'teaching', 244, 66, [27, 15, 32], '07:00–22:30', '换课 3m', ['李四光', '李四光楼', '四光楼']),
    building('yifu', '逸夫教学楼', 'ED-05', 'teaching', 256, 158, [19, 16, 24], '07:00–22:00', '电梯 4m', ['逸夫', '逸夫楼']),
    building('lib', '中心图书馆', 'LB-06', 'library', 332, 108, [23, 18, 29], '08:00–22:00', '闸机 2m', ['图书馆', '中图']),
  ], [
    road('e1', 'dorm', 'cainiao', 5, 'normal', '林荫主道'),
    road('e2', 'cainiao', 'canteen', 4, 'normal', '北侧通道'),
    road('e3', 'cainiao', 'yifu', 6, 'normal', '银杏干道'),
    road('e4', 'canteen', 'lisiguang', 6, 'normal', '广场连廊'),
    road('e5', 'yifu', 'lisiguang', 5, 'stairs', '台阶近道（仅步行）'),
    road('e6', 'lisiguang', 'lib', 4, 'normal', '东侧连桥'),
    road('e7', 'yifu', 'lib', 5, 'normal', '南侧绿道'),
    road('e8', 'dorm', 'yifu', 9, 'normal', '南环路'),
  ]),
  profile('thu_main', '清华大学', '主校区', 'THU-MAIN', 'zijing', 'sixth', [
    building('zijing', '紫荆宿舍', 'ND-01', 'dorm', 68, 98, [21, 14, 24]),
    building('sixth', '六教', 'ED-02', 'teaching', 263, 156, [27, 15, 32]),
    building('taoli', '桃李园', 'FD-03', 'canteen', 183, 68, [25, 18, 16]),
    building('tmall', '天猫校园', 'PK-04', 'depot', 116, 179, [20, 12, 12]),
    building('thu-lib', '图书馆', 'LB-05', 'library', 317, 83, [23, 18, 29]),
  ], [
    road('t1', 'zijing', 'tmall', 5), road('t2', 'zijing', 'taoli', 6),
    road('t3', 'tmall', 'sixth', 8), road('t4', 'taoli', 'sixth', 5, 'stairs', '台阶近道'),
    road('t5', 'taoli', 'thu-lib', 6), road('t6', 'thu-lib', 'sixth', 4),
  ]),
  profile('custom_blank', '自定义学校', '新校区', 'MY-CAMPUS', 'home', 'main', [
    building('home', '宿舍起点', 'BL-01', 'dorm', 91, 157, [21, 14, 24]),
    building('main', '主教学楼', 'BL-02', 'teaching', 258, 95, [27, 15, 32]),
  ], [road('b1', 'home', 'main', 8)]),
];

/** 新建一个独立的自定义校区，默认内置起点与主教学楼节点及 1 条连通主干路。 */
export function createCustomCampusProfileV2(input: {
  school: string;
  name: string;
  short?: string;
  startName?: string;
  goalName?: string;
  existingIds?: readonly string[];
}): CampusProfileV2 {
  const school = input.school.trim();
  const name = input.name.trim();
  if (!school || !name) throw new Error('学校名与校区名不能为空。');
  const existing = new Set(input.existingIds ?? []);
  let id = `campus-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  while (existing.has(id)) {
    id = `campus-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }
  const rawShort = (input.short ?? '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const short = rawShort || `CAMPUS-${id.slice(-4).toUpperCase()}`;
  const startLabel = input.startName?.trim() || '宿舍起点';
  const goalLabel = input.goalName?.trim() || '主教学楼';
  const startId = 'home';
  const goalId = 'main';
  return {
    id,
    school,
    name,
    short,
    defaultStartNodeId: startId,
    defaultGoalNodeId: goalId,
    nodes: [
      building(startId, startLabel, 'BL-01', 'dorm', 91, 157, [21, 14, 24], '00:00–24:00', '0m', ['宿舍', '起点']),
      building(goalId, goalLabel, 'BL-02', 'teaching', 258, 95, [27, 15, 32], '07:00–22:30', '暂无记录', ['教学楼']),
    ],
    edges: [road('b1', startId, goalId, 8, 'normal', `${startLabel} — ${goalLabel}`)],
    periodSchedule: clonePeriodSchedule(DEFAULT_PERIOD_SCHEDULE),
    builtin: false,
    updatedAt: new Date().toISOString(),
  };
}

/** 返回默认步行基线。画布布局坐标不参与通勤耗时估算。 */
export function estimateWalkMinutesByCoords(a: Pick<CampusNodeV2, 'x' | 'y'>, b: Pick<CampusNodeV2, 'x' | 'y'>): number {
  void a;
  void b;
  return 5;
}

export type NewCampusBuildingInput = {
  name: string;
  kind: BuildingKind;
  x: number;
  y: number;
  sizePreset?: BuildingSizePreset;
  w?: number;
  d?: number;
  h?: number;
  aliases?: string[];
  open?: string;
  peakQueue?: string;
  queueBuckets?: CampusNodeV2['queueBuckets'];
};

export type AddBuildingOptions = { autoConnectNearest?: number };

function validateNewBuilding(input: NewCampusBuildingInput): void {
  if (!input || typeof input.name !== 'string' || !input.name.trim()
      || !['teaching', 'dorm', 'library', 'canteen', 'depot'].includes(input.kind)
      || !Number.isFinite(input.x) || !Number.isFinite(input.y)
      || input.x < 24 || input.x > 376 || input.y < 24 || input.y > 196
      || (input.sizePreset !== undefined && !(input.sizePreset in BUILDING_SIZE_PRESETS))) {
    throw new Error('新建筑资料无效。');
  }
  for (const key of ['w', 'd', 'h'] as const) {
    const value = input[key];
    if (value !== undefined && (!Number.isInteger(value)
        || value < DIMENSION_LIMITS[key][0] || value > DIMENSION_LIMITS[key][1])) {
      throw new Error('建筑尺寸超出有效范围。');
    }
  }
  if (input.aliases !== undefined && (!Array.isArray(input.aliases)
      || input.aliases.some((alias) => typeof alias !== 'string'))) throw new Error('建筑别名无效。');
  if (input.queueBuckets !== undefined && !isQueueBuckets(input.queueBuckets)) throw new Error('排队基线无效。');
}

export function addBuildingToCampus(
  campus: CampusProfileV2,
  input: NewCampusBuildingInput,
  options: AddBuildingOptions = {},
): CampusProfileV2 {
  validateNewBuilding(input);
  if (campus.nodes.some((node) => node.name.trim() === input.name.trim())) throw new Error('建筑名称已存在。');
  const count = options.autoConnectNearest ?? 2;
  if (!Number.isInteger(count) || count < 0) throw new Error('自动连接数量无效。');
  const number = nextBuildingNumber(campus);
  const id = `building-${number}`;
  const code = nextBuildingCode(campus, input.kind);
  const preset = input.sizePreset ?? 'M';
  const dimensions = presetDimensions(input.kind, preset);
  const node: CampusNodeV2 = {
    id,
    name: input.name.trim(),
    code,
    kind: input.kind,
    x: input.x,
    y: input.y,
    ...dimensions,
    ...(input.w === undefined ? {} : { w: input.w }),
    ...(input.d === undefined ? {} : { d: input.d }),
    ...(input.h === undefined ? {} : { h: input.h }),
    open: input.open?.trim() || '待补充',
    peakQueue: input.peakQueue?.trim() || '待采样',
    aliases: [...new Set((input.aliases ?? []).map((alias) => alias.trim()).filter(Boolean))],
    ...(input.queueBuckets === undefined ? {} : { queueBuckets: { ...input.queueBuckets } }),
  };
  const nearest = [...campus.nodes]
    .sort((left, right) => Math.hypot(left.x - node.x, left.y - node.y) - Math.hypot(right.x - node.x, right.y - node.y))
    .slice(0, count);
  const edges = nearest.map((other) => road(
    edgeIdFor(campus, node.id, other.id), node.id, other.id,
    estimateWalkMinutesByCoords(node, other), 'normal', `${node.name} — ${other.name}`,
  ));
  return {
    ...campus,
    nodes: [...campus.nodes, node],
    edges: [...campus.edges, ...edges.map((edge) => ({ ...edge, manualWalk: false }))],
    defaultStartNodeId: campus.defaultStartNodeId || node.id,
    defaultGoalNodeId: campus.defaultGoalNodeId || (node.kind === 'teaching' ? node.id : campus.defaultGoalNodeId),
    updatedAt: new Date().toISOString(),
  };
}

export type CampusBuildingPatch = Partial<Omit<CampusNodeV2, 'id'>>;

export function updateBuildingInCampus(campus: CampusProfileV2, nodeId: string, patch: CampusBuildingPatch): CampusProfileV2 {
  const existing = campus.nodes.find((node) => node.id === nodeId);
  if (!existing) return campus;
  const candidate = { ...existing, ...patch, id: nodeId };
  validateCampusNode(candidate);
  if (campus.nodes.some((node) => node.id !== nodeId && node.name.trim() === candidate.name.trim())) {
    throw new Error('建筑名称已存在。');
  }
  if (campus.nodes.some((node) => node.id !== nodeId && node.code === candidate.code)) throw new Error('建筑编号已存在。');
  return {
    ...campus,
    nodes: campus.nodes.map((node) => node.id === nodeId ? candidate : node),
    updatedAt: new Date().toISOString(),
  };
}

export function removeBuildingFromCampus(campus: CampusProfileV2, nodeId: string): CampusProfileV2 {
  if (!campus.nodes.some((node) => node.id === nodeId)) return campus;
  const nodes = campus.nodes.filter((node) => node.id !== nodeId);
  const defaultStartNodeId = campus.defaultStartNodeId === nodeId ? nodes[0]?.id ?? '' : campus.defaultStartNodeId;
  const defaultGoalNodeId = campus.defaultGoalNodeId === nodeId
    ? nodes.find((node) => node.kind === 'teaching')?.id ?? nodes[0]?.id ?? ''
    : campus.defaultGoalNodeId;
  return {
    ...campus,
    nodes,
    edges: campus.edges.filter((edge) => edge.from !== nodeId && edge.to !== nodeId),
    defaultStartNodeId,
    defaultGoalNodeId,
    updatedAt: new Date().toISOString(),
  };
}

export function moveBuildingInCampus(campus: CampusProfileV2, nodeId: string, x: number, y: number): CampusProfileV2 {
  const node = campus.nodes.find((entry) => entry.id === nodeId);
  if (!node) return campus;
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('建筑坐标无效。');
  const moved = { ...node, x: clamp(x, 24, 376), y: clamp(y, 24, 196) };
  if (moved.x === node.x && moved.y === node.y) return campus;
  const incidentEdges = campus.edges;
  return {
    ...campus,
    nodes: campus.nodes.map((entry) => entry.id === nodeId ? moved : entry),
    edges: incidentEdges,
    updatedAt: new Date().toISOString(),
  };
}

export function toggleEdgeBetweenNodes(campus: CampusProfileV2, fromId: string, toId: string, attr: EdgeAttr): CampusProfileV2 {
  if (fromId === toId) throw new Error('路段需要连接两栋不同建筑。');
  if (!['normal', 'stairs', 'blocked'].includes(attr)) throw new Error('路段类型无效。');
  const from = campus.nodes.find((node) => node.id === fromId);
  const to = campus.nodes.find((node) => node.id === toId);
  if (!from || !to) throw new Error('路段端点不存在。');
  const index = campus.edges.findIndex((edge) => sameEndpoints(edge, fromId, toId));
  if (index >= 0) {
    return { ...campus, edges: campus.edges.filter((_, edgeIndex) => edgeIndex !== index), updatedAt: new Date().toISOString() };
  }
  const edge = road(edgeIdFor(campus, fromId, toId), fromId, toId,
    estimateWalkMinutesByCoords(from, to), attr, `${from.name} — ${to.name}`);
  return { ...campus, edges: [...campus.edges, edge], updatedAt: new Date().toISOString() };
}

export function setEdgeAttr(campus: CampusProfileV2, edgeId: string, attr: EdgeAttr): CampusProfileV2 {
  if (!['normal', 'stairs', 'blocked'].includes(attr)) throw new Error('路段类型无效。');
  if (!campus.edges.some((edge) => edge.id === edgeId)) return campus;
  return {
    ...campus,
    edges: campus.edges.map((edge) => edge.id === edgeId ? { ...edge, attr } : edge),
    updatedAt: new Date().toISOString(),
  };
}

export function setEdgeWalkMin(campus: CampusProfileV2, edgeId: string, walkMin: number): CampusProfileV2 {
  if (!Number.isFinite(walkMin) || walkMin < .5 || walkMin > 120) throw new Error('路段耗时须为 0.5 至 120 分钟。');
  if (!campus.edges.some((edge) => edge.id === edgeId)) return campus;
  return {
    ...campus,
    edges: campus.edges.map((edge) => edge.id === edgeId
      ? { ...edge, walkMin, bikeMin: +(walkMin * 4.8 / 13.5).toFixed(1), manualWalk: true }
      : edge),
    updatedAt: new Date().toISOString(),
  };
}

function sameEndpoints(edge: CampusEdgeV2, from: string, to: string): boolean {
  return (edge.from === from && edge.to === to) || (edge.from === to && edge.to === from);
}

export function exportCampusV2ShareJson(campus: CampusProfileV2): string {
  const nodes = campus.nodes.filter((node) => node.kind !== 'dorm');
  const keptIds = new Set(nodes.map((node) => node.id));
  const share: CampusProfileV2 = {
    ...campus,
    nodes: nodes.map((node) => ({ ...node, aliases: [...node.aliases] })),
    edges: campus.edges.filter((edge) => keptIds.has(edge.from) && keptIds.has(edge.to)).map((edge) => ({ ...edge })),
    defaultStartNodeId: keptIds.has(campus.defaultStartNodeId) ? campus.defaultStartNodeId : '',
    defaultGoalNodeId: keptIds.has(campus.defaultGoalNodeId) ? campus.defaultGoalNodeId : '',
    periodSchedule: clonePeriodSchedule(campus.periodSchedule),
  };
  return JSON.stringify(share);
}

export function importCampusV2ShareJson(value: string): CampusProfileV2 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('校园分享文件格式无效。');
  }
  if (!isRecord(parsed) || typeof parsed.id !== 'string' || !parsed.id.trim()
      || typeof parsed.school !== 'string' || !parsed.school.trim()
      || typeof parsed.name !== 'string' || !parsed.name.trim()
      || typeof parsed.short !== 'string' || !parsed.short.trim()
      || typeof parsed.defaultStartNodeId !== 'string' || typeof parsed.defaultGoalNodeId !== 'string'
      || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges)
      || !isPeriodSchedule(parsed.periodSchedule) || typeof parsed.updatedAt !== 'string'
      || !Number.isFinite(Date.parse(parsed.updatedAt))
      || (parsed.builtin !== undefined && typeof parsed.builtin !== 'boolean')
      || Object.keys(parsed).some((key) => !['id', 'school', 'name', 'short', 'defaultStartNodeId', 'defaultGoalNodeId', 'nodes', 'edges', 'periodSchedule', 'builtin', 'updatedAt'].includes(key))) {
    throw new Error('校园分享文件格式无效。');
  }
  const nodes = parsed.nodes;
  const edges = parsed.edges;
  if (!nodes.every(isCampusNode) || !edges.every(isCampusEdge)) throw new Error('校园分享文件包含无效建筑或路段。');
  if (nodes.some((node) => node.kind === 'dorm')) throw new Error('校园分享文件不得包含宿舍节点。');
  const nodeIds = new Set<string>();
  const codes = new Set<string>();
  const names = new Set<string>();
  for (const node of nodes) {
    if (nodeIds.has(node.id) || codes.has(node.code) || names.has(node.name.trim())) throw new Error('校园分享文件包含重复建筑。');
    nodeIds.add(node.id);
    codes.add(node.code);
    names.add(node.name.trim());
  }
  if ((parsed.defaultStartNodeId && !nodeIds.has(parsed.defaultStartNodeId))
      || (parsed.defaultGoalNodeId && !nodeIds.has(parsed.defaultGoalNodeId))) throw new Error('默认起点或终点引用了不存在的建筑。');
  const edgeIds = new Set<string>();
  const endpointPairs = new Set<string>();
  for (const edge of edges) {
    const pair = [edge.from, edge.to].sort().join('|');
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to) || edge.from === edge.to
        || edgeIds.has(edge.id) || endpointPairs.has(pair)) throw new Error('校园分享文件包含无效路段引用。');
    edgeIds.add(edge.id);
    endpointPairs.add(pair);
  }
  return {
    id: parsed.id,
    school: parsed.school,
    name: parsed.name,
    short: parsed.short,
    defaultStartNodeId: parsed.defaultStartNodeId,
    defaultGoalNodeId: parsed.defaultGoalNodeId,
    nodes: nodes.map((node) => ({ ...node, aliases: [...node.aliases], ...(node.queueBuckets ? { queueBuckets: { ...node.queueBuckets } } : {}) })),
    edges: edges.map((edge) => ({ ...edge })),
    periodSchedule: clonePeriodSchedule(parsed.periodSchedule),
    ...(parsed.builtin === undefined ? {} : { builtin: parsed.builtin }),
    updatedAt: parsed.updatedAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPeriodSchedule(value: unknown): value is PeriodSchedule {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id.trim()
      || typeof value.name !== 'string' || !value.name.trim() || !Array.isArray(value.periods) || value.periods.length === 0
      || Object.keys(value).some((key) => !['id', 'name', 'periods', 'morningCount', 'afternoonCount', 'eveningCount', 'winterOffsetMin'].includes(key))) return false;
  for (const key of ['morningCount', 'afternoonCount', 'eveningCount'] as const) {
    if (value[key] !== undefined && (typeof value[key] !== 'number' || !Number.isInteger(value[key]) || value[key] < 0)) return false;
  }
  if (value.winterOffsetMin !== undefined
      && (typeof value.winterOffsetMin !== 'number' || !Number.isInteger(value.winterOffsetMin) || value.winterOffsetMin < 0 || value.winterOffsetMin > 90)) return false;
  let previousEnd = -1;
  return value.periods.every((period) => {
    if (!isRecord(period) || typeof period.startTime !== 'string' || typeof period.endTime !== 'string'
        || Object.keys(period).some((key) => !['startTime', 'endTime'].includes(key))) return false;
    const start = timeOfDay(period.startTime);
    const end = timeOfDay(period.endTime);
    if (start === null || end === null || start >= end || start < previousEnd) return false;
    previousEnd = end;
    return true;
  });
}

function timeOfDay(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours <= 23 && minutes <= 59 ? hours * 60 + minutes : null;
}

function validateCampusNode(node: CampusNodeV2): void {
  if (!isCampusNode(node) || node.kind === 'dorm' && !node.name.trim()) throw new Error('建筑资料无效。');
}

function isCampusNode(value: unknown): value is CampusNodeV2 {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id.trim()
      || typeof value.name !== 'string' || !value.name.trim()
      || typeof value.code !== 'string' || !value.code.trim()
      || !['teaching', 'dorm', 'library', 'canteen', 'depot'].includes(String(value.kind))
      || !Number.isFinite(value.x) || Number(value.x) < 24 || Number(value.x) > 376
      || !Number.isFinite(value.y) || Number(value.y) < 24 || Number(value.y) > 196
      || !validDimension(value.w, 'w') || !validDimension(value.d, 'd') || !validDimension(value.h, 'h')
      || typeof value.open !== 'string' || typeof value.peakQueue !== 'string'
      || !Array.isArray(value.aliases) || value.aliases.some((alias) => typeof alias !== 'string')) return false;
  if (value.queueBuckets !== undefined) {
    if (!isQueueBuckets(value.queueBuckets)) return false;
  }
  return Object.keys(value).every((key) => ['id', 'name', 'code', 'kind', 'x', 'y', 'w', 'd', 'h', 'open', 'peakQueue', 'queueBuckets', 'aliases'].includes(key));
}

function isQueueBuckets(value: unknown): value is NonNullable<CampusNodeV2['queueBuckets']> {
  if (!isRecord(value)) return false;
  return (['normal', 'lunch', 'evening'] as const)
    .every((key) => Number.isFinite(value[key]) && Number(value[key]) >= 0)
    && Object.keys(value).every((key) => ['normal', 'lunch', 'evening'].includes(key));
}

function validDimension(value: unknown, key: keyof typeof DIMENSION_LIMITS): boolean {
  return Number.isInteger(value) && Number(value) >= DIMENSION_LIMITS[key][0] && Number(value) <= DIMENSION_LIMITS[key][1];
}

function isCampusEdge(value: unknown): value is CampusEdgeV2 {
  return isRecord(value)
    && typeof value.id === 'string' && Boolean(value.id.trim())
    && typeof value.from === 'string' && Boolean(value.from.trim())
    && typeof value.to === 'string' && Boolean(value.to.trim())
    && typeof value.walkMin === 'number' && Number.isFinite(value.walkMin) && Number(value.walkMin) > 0
    && (value.bikeMin === undefined || typeof value.bikeMin === 'number' && Number.isFinite(value.bikeMin) && value.bikeMin >= 0)
    && (value.manualWalk === undefined || typeof value.manualWalk === 'boolean')
    && (value.closed === undefined || typeof value.closed === 'boolean')
    && ['normal', 'stairs', 'blocked'].includes(String(value.attr))
    && typeof value.label === 'string'
    && Object.keys(value).every((key) => ['id', 'from', 'to', 'walkMin', 'bikeMin', 'manualWalk', 'closed', 'attr', 'label'].includes(key));
}

export function resolveCampusV2ToPlannerEdges(
  campus: CampusProfileV2,
  mobility: MobilityProfile,
  extraBlockedEdgeIds?: readonly string[] | ReadonlySet<string>,
): [string, string, number][] {
  const blockedIds = extraBlockedEdgeIds instanceof Set ? extraBlockedEdgeIds : new Set(extraBlockedEdgeIds ?? []);
  const nodesById = new Map(campus.nodes.map((node) => [node.id, node]));
  const result: [string, string, number][] = [];
  for (const edge of campus.edges) {
    if (edge.attr === 'blocked' || blockedIds.has(edge.id) || (edge.attr === 'stairs' && !mobility.allowStairs)) continue;
    const from = nodesById.get(edge.from);
    const to = nodesById.get(edge.to);
    if (!from || !to) continue;
    const minutes = edge.walkMin <= 3
      ? edge.walkMin
      : Math.ceil(edge.walkMin * mobility.ratio) + mobility.overheadMin;
    result.push([from.name, to.name, minutes]);
  }
  return result;
}

export type CampusPathV2 = { nodeIds: string[]; minutes: number };

export function computeShortestPathV2(
  campus: CampusProfileV2,
  fromNodeId: string,
  toNodeId: string,
  mobility: MobilityProfile,
  extraBlockedEdgeIds?: readonly string[] | ReadonlySet<string>,
): CampusPathV2 | null {
  const nodeIds = new Set(campus.nodes.map((node) => node.id));
  if (!nodeIds.has(fromNodeId) || !nodeIds.has(toNodeId)) return null;
  if (fromNodeId === toNodeId) return { nodeIds: [fromNodeId], minutes: 0 };
  const blockedIds = extraBlockedEdgeIds instanceof Set ? extraBlockedEdgeIds : new Set(extraBlockedEdgeIds ?? []);
  const graph = new Map<string, Array<{ nodeId: string; minutes: number }>>();
  for (const edge of campus.edges) {
    if (edge.attr === 'blocked' || blockedIds.has(edge.id) || (edge.attr === 'stairs' && !mobility.allowStairs)
        || !nodeIds.has(edge.from) || !nodeIds.has(edge.to)) continue;
    const minutes = edge.walkMin <= 3
      ? edge.walkMin
      : Math.ceil(edge.walkMin * mobility.ratio) + mobility.overheadMin;
    graph.set(edge.from, [...(graph.get(edge.from) ?? []), { nodeId: edge.to, minutes }]);
    graph.set(edge.to, [...(graph.get(edge.to) ?? []), { nodeId: edge.from, minutes }]);
  }
  const distance = new Map<string, number>([[fromNodeId, 0]]);
  const previous = new Map<string, string>();
  const pending = new Set([fromNodeId]);
  while (pending.size > 0) {
    let current = '';
    let currentDistance = Number.POSITIVE_INFINITY;
    for (const candidate of pending) {
      const candidateDistance = distance.get(candidate) ?? Number.POSITIVE_INFINITY;
      if (candidateDistance < currentDistance) {
        current = candidate;
        currentDistance = candidateDistance;
      }
    }
    pending.delete(current);
    if (current === toNodeId) break;
    for (const neighbor of graph.get(current) ?? []) {
      const nextDistance = currentDistance + neighbor.minutes;
      if (nextDistance < (distance.get(neighbor.nodeId) ?? Number.POSITIVE_INFINITY)) {
        distance.set(neighbor.nodeId, nextDistance);
        previous.set(neighbor.nodeId, current);
        pending.add(neighbor.nodeId);
      }
    }
  }
  const minutes = distance.get(toNodeId);
  if (minutes === undefined) return null;
  const path = [toNodeId];
  let cursor = toNodeId;
  while (cursor !== fromNodeId) {
    const parent = previous.get(cursor);
    if (!parent) return null;
    path.unshift(parent);
    cursor = parent;
  }
  return { nodeIds: path, minutes };
}
