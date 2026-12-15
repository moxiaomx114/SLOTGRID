import { campusPresets, getCampusPreset, type CampusPreset, type CampusPresetId } from './campus-presets.ts';
import { parseClock } from './time.ts';

export type CustomCampusId = `custom:${string}`;
export type CampusId = CampusPresetId | CustomCampusId;
export type PlaceKind = 'teaching' | 'dorm' | 'food' | 'parcel' | 'gate' | 'other';
export type CampusPlaceEntry = { name: string; kind: PlaceKind; aliases: string[] };
export type CampusEdgeEntry = { from: string; to: string; walkMinutes: number };
export type PeriodSchedule = {
  id: string;
  name: string;
  periods: { startTime: string; endTime: string }[];
  morningCount?: number;
  afternoonCount?: number;
  eveningCount?: number;
  winterOffsetMin?: number;
};
export function effectivePeriodPairs(schedule: PeriodSchedule, season: 'summer' | 'winter', shift: number): [number, number][] {
  const offset = season === 'winter' ? Math.max(0, Math.min(90, Number(schedule.winterOffsetMin) || 0)) : 0;
  const morningCount = schedule.morningCount ?? schedule.periods.length;
  let previousEnd = -1;
  return schedule.periods.map((period, index) => {
    const start = parseClock(period.startTime) ?? 480;
    const end = parseClock(period.endTime) ?? start + 45;
    const effectiveStart = offset > 0 && (index >= morningCount || start >= 720)
      ? Math.max(start - offset, previousEnd)
      : start;
    previousEnd = effectiveStart + end - start;
    return [effectiveStart + shift, previousEnd + shift];
  });
}
export type CustomCampus = {
  id: CustomCampusId;
  name: string;
  schoolName: string;
  campusName: string;
  places: CampusPlaceEntry[];
  edges: CampusEdgeEntry[];
  periodSchedule: PeriodSchedule;
  defaultStart: string;
  defaultGoal: string;
  defaultBuffer: number;
};
export type ResolvedCampus = Omit<CampusPreset, 'id' | 'places' | 'edges'> & {
  id: CampusId;
  places: string[];
  edges: [string, string, number][];
  placeEntries: CampusPlaceEntry[];
  periodSchedule: PeriodSchedule;
};

const makeTemplate = (
  id: string,
  name: string,
  sections: [string[], number][],
  winterOffsetMin: number,
): PeriodSchedule => {
  const periods = sections.flatMap(([starts, duration]) => starts.map((startTime) => ({
    startTime,
    endTime: addMinutes(startTime, duration),
  })));
  return {
    id,
    name,
    periods,
    morningCount: sections[0]?.[0].length ?? 0,
    afternoonCount: sections[1]?.[0].length ?? 0,
    eveningCount: sections[2]?.[0].length ?? 0,
    winterOffsetMin,
  };
};
function addMinutes(time: string, minutes: number): string {
  const [hours, mins] = time.split(':').map(Number);
  const total = hours * 60 + mins + minutes;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
export const PERIOD_TEMPLATES: PeriodSchedule[] = [
  makeTemplate('std_45_444', '标准 45 分制（4+4+4 · 晚间 5 分课间）', [
    [['08:00', '08:55', '10:00', '10:55'], 45],
    [['13:30', '14:25', '15:30', '16:25'], 45],
    [['18:30', '19:20', '20:10', '21:00'], 45],
  ], 0),
  makeTemplate('std_45_1400', '南方常见 45 分制（下午 14:00 · 4+4+3）', [
    [['08:00', '08:55', '10:00', '10:55'], 45],
    [['14:00', '14:55', '16:00', '16:55'], 45],
    [['19:00', '19:55', '20:50'], 45],
  ], 30),
  makeTemplate('std_50_443', '50 分钟制（4+4+3）', [
    [['08:00', '09:00', '10:10', '11:10'], 50],
    [['14:00', '15:00', '16:10', '17:10'], 50],
    [['19:00', '20:00', '21:00'], 50],
  ], 30),
  makeTemplate('std_45_543', '上午五节制（5+4+3）', [
    [['08:00', '08:55', '09:55', '10:50', '11:40'], 45],
    [['13:30', '14:25', '15:25', '16:20'], 45],
    [['18:30', '19:25', '20:20'], 45],
  ], 0),
  makeTemplate('thu_6_big', '六大节制（2+2+2 · 每节 95 分）', [
    [['08:00', '09:50'], 95],
    [['13:30', '15:20'], 95],
    [['19:20', '21:05'], 95],
  ], 0),
];

const LEGACY_PERIOD_TEMPLATE_IDS: Readonly<Record<string, string>> = {
  '12_0800': 'std_45_444',
  '12_0820': 'std_45_444',
  '12_0830': 'std_45_444',
  '11_0800': 'std_50_443',
  '6_0800': 'thu_6_big',
};

export function findPeriodTemplate(id: string): PeriodSchedule | undefined {
  const resolvedId = LEGACY_PERIOD_TEMPLATE_IDS[id] ?? id;
  return PERIOD_TEMPLATES.find((template) => template.id === resolvedId);
}

const presetEntries = (preset: CampusPreset): CampusPlaceEntry[] => preset.places.map((name) => ({ name, kind: inferKind(name), aliases: [] }));
function inferKind(name: string): PlaceKind {
  if (/宿舍|公寓|寝室/.test(name)) return 'dorm';
  if (/食堂|餐厅|餐/.test(name)) return 'food';
  if (/驿站|快递|菜鸟|近邻宝|丰巢/.test(name)) return 'parcel';
  if (/门|校门|入口/.test(name)) return 'gate';
  if (/教学楼|教室|教|楼|馆/.test(name)) return 'teaching';
  return 'other';
}
const presetPeriod = PERIOD_TEMPLATES[0];
export function createCustomCampus(schoolName: string, campusName: string, periodSchedule = presetPeriod): CustomCampus {
  const school = schoolName.trim() || '我的大学';
  const campus = campusName.trim() || '主校区';
  const suffix = `${school}-${campus}`.normalize('NFKC').replace(/[^\p{L}\p{N}-]+/gu, '-').replace(/^-|-$/g, '') || 'campus';
  return { id: `custom:${suffix}`, name: `${school} ${campus}`, schoolName: school, campusName: campus, places: [], edges: [], periodSchedule, defaultStart: '', defaultGoal: '', defaultBuffer: 10 };
}
export function clonePresetToCustomCampus(presetId: CampusPresetId, name?: string): CustomCampus {
  const preset = getCampusPreset(presetId);
  const campus = createCustomCampus(name ?? preset.name, '副本');
  return { ...campus, name: name ?? preset.name, places: presetEntries(preset), edges: preset.edges.map(([from, to, walkMinutes]) => ({ from, to, walkMinutes })), defaultStart: preset.defaultStart, defaultGoal: preset.defaultGoal };
}
export function resolveActiveCampus(id: CampusId, customCampuses: CustomCampus[] = []): ResolvedCampus {
  if (id.startsWith('custom:')) {
    const custom = customCampuses.find((campus) => campus.id === id);
    if (custom) return { ...getCampusPreset('default_demo'), ...custom, tasks: [], schedule: [], id: custom.id, places: custom.places.map(({ name }) => name), edges: custom.edges.map(({ from, to, walkMinutes }) => [from, to, walkMinutes]), placeEntries: custom.places };
  }
  const preset = getCampusPreset(id as CampusPresetId);
  return { ...preset, placeEntries: presetEntries(preset), periodSchedule: presetPeriod };
}
export function upsertCampusPlace(campus: CustomCampus, place: CampusPlaceEntry): CustomCampus {
  if (!place || typeof place.name !== 'string' || !['teaching', 'dorm', 'food', 'parcel', 'gate', 'other'].includes(place.kind) || !Array.isArray(place.aliases)) return campus;
  const name = place.name.trim();
  if (!name) return campus;
  const normalized = { ...place, name, aliases: [...new Set(place.aliases.filter((alias): alias is string => typeof alias === 'string').map((alias) => alias.trim()).filter(Boolean))] };
  const places = campus.places.some((entry) => entry.name === name)
    ? campus.places.map((entry) => entry.name === name ? normalized : entry)
    : [...campus.places, normalized];
  return { ...campus, places };
}
export function upsertCampusEdge(campus: CustomCampus, edge: CampusEdgeEntry): CustomCampus {
  const walkMinutes = edge.walkMinutes;
  if (edge.from === edge.to || !campus.places.some(({ name }) => name === edge.from) || !campus.places.some(({ name }) => name === edge.to) || !Number.isInteger(walkMinutes) || walkMinutes < 1) return campus;
  const identity = [edge.from, edge.to].sort().join('|');
  const edges = campus.edges.filter((entry) => [entry.from, entry.to].sort().join('|') !== identity);
  return { ...campus, edges: [...edges, { from: edge.from, to: edge.to, walkMinutes }] };
}
export function removeCampusPlace(campus: CustomCampus, name: string): CustomCampus {
  return { ...campus, places: campus.places.filter((place) => place.name !== name), edges: campus.edges.filter((edge) => edge.from !== name && edge.to !== name) };
}
export function mergeMappedPlacesAndEdges(campus: CustomCampus, mapped: { places: CampusPlaceEntry[]; edges: CampusEdgeEntry[] }): CustomCampus {
  let result = mapped.places.reduce(upsertCampusPlace, campus);
  for (const edge of mapped.edges) result = upsertCampusEdge(result, edge);
  return result;
}
export function exportCampusShareJson(campus: CustomCampus): string {
  return JSON.stringify({ ...campus, places: campus.places.filter(({ kind }) => kind !== 'dorm'), edges: campus.edges.filter(({ from, to }) => campus.places.some((place) => place.name === from && place.kind !== 'dorm') && campus.places.some((place) => place.name === to && place.kind !== 'dorm')) });
}
export function importCampusShareJson(value: string): CustomCampus {
  const parsed = JSON.parse(value) as Partial<CustomCampus>;
  if (typeof parsed.schoolName !== 'string' || typeof parsed.campusName !== 'string' || !Array.isArray(parsed.places) || !Array.isArray(parsed.edges)) throw new Error('校区分享文件格式无效。');
  let campus = createCustomCampus(parsed.schoolName, parsed.campusName, parsed.periodSchedule ?? presetPeriod);
  for (const place of parsed.places) if (isPlace(place) && place.kind !== 'dorm') campus = upsertCampusPlace(campus, place);
  for (const edge of parsed.edges) if (isEdge(edge)) campus = upsertCampusEdge(campus, edge);
  return { ...campus, defaultStart: typeof parsed.defaultStart === 'string' ? parsed.defaultStart : '', defaultGoal: typeof parsed.defaultGoal === 'string' ? parsed.defaultGoal : '' };
}
function isPlace(value: unknown): value is CampusPlaceEntry { return Boolean(value && typeof value === 'object' && typeof (value as CampusPlaceEntry).name === 'string' && ['teaching', 'dorm', 'food', 'parcel', 'gate', 'other'].includes((value as CampusPlaceEntry).kind) && Array.isArray((value as CampusPlaceEntry).aliases)); }
function isEdge(value: unknown): value is CampusEdgeEntry { return Boolean(value && typeof value === 'object' && typeof (value as CampusEdgeEntry).from === 'string' && typeof (value as CampusEdgeEntry).to === 'string' && Number.isInteger((value as CampusEdgeEntry).walkMinutes) && (value as CampusEdgeEntry).walkMinutes > 0); }
