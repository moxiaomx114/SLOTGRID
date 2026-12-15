import { audit, plan } from './planner.ts';
import type { CampusSnapshot, RoutePlan } from './types.ts';

export type MobilityMode = 'walk' | 'bike' | 'snow';
export type Edge = [string, string, number];

export function applyMobilityEdges(edges: Edge[], mode: MobilityMode, blockedEdges: [string, string][] = []): Edge[] {
  const blocked = new Set(blockedEdges.map(([from, to]) => [from, to].sort().join('|')));
  return edges.filter(([from, to]) => !blocked.has([from, to].sort().join('|')))
    .map(([from, to, minutes]) => [from, to, mode === 'walk' ? minutes
      : mode === 'snow' ? Math.ceil(minutes * 1.35)
        : minutes <= 3 ? minutes : Math.max(2, Math.ceil(minutes * 0.45))]);
}

export function suggestBikeRecovery(
  snapshot: CampusSnapshot,
  result: RoutePlan,
  currentMode: MobilityMode,
): { suggested: boolean; mode: 'bike'; result: RoutePlan | null; savedMinutes: number; message: string } {
  const needsRecovery = result.status === 'handoff' || result.skipped.length > 0;
  if (!needsRecovery || currentMode === 'bike') {
    return { suggested: false, mode: 'bike', result: null, savedMinutes: 0, message: '' };
  }
  const bikeSnapshot = { ...snapshot, edges: applyMobilityEdges(snapshot.base_edges ?? snapshot.edges, 'bike') };
  const bikeResult = plan(bikeSnapshot);
  if (bikeResult.status !== 'ok' || audit(bikeSnapshot, bikeResult).length > 0) {
    return { suggested: false, mode: 'bike', result: null, savedMinutes: 0, message: '' };
  }
  const savedMinutes = result.status === 'ok' && result.arrival !== null
    ? Math.max(0, result.arrival - bikeResult.arrival!)
    : Math.max(0, snapshot.deadline - bikeResult.arrival!);
  return {
    suggested: true, mode: 'bike', result: bikeResult, savedMinutes,
    message: `切换骑行可准时到达，并${result.status === 'ok' ? `节省约 ${savedMinutes} 分钟` : '完成原先无法安排的跨区行程'}。`,
  };
}

export type ParsedNotice = { code: string | null; place: string | null; carrier: string | null; text: string };

export function parseNoticeText(text: string, knownPlaces: string[]): ParsedNotice {
  const code = text.match(/\b(?:\d{1,2}-\d{1,2}-\d{3,6}|\d{4,8})\b/)?.[0] ?? null;
  const station = knownPlaces.find((place) => /菜鸟|驿站|丰巢|快递|近邻宝/.test(place));
  const place = knownPlaces.find((candidate) => text.includes(candidate))
    ?? (/菜鸟/.test(text) ? knownPlaces.find((candidate) => candidate.includes('菜鸟'))
      : /丰巢/.test(text) ? knownPlaces.find((candidate) => candidate.includes('丰巢'))
        : /顺丰/.test(text) ? knownPlaces.find((candidate) => candidate.includes('顺丰'))
          : /中通/.test(text) ? knownPlaces.find((candidate) => candidate.includes('中通'))
            : /京东/.test(text) ? knownPlaces.find((candidate) => candidate.includes('京东')) : undefined) ?? station ?? null;
  const carrier = /菜鸟/.test(text) ? '菜鸟' : /丰巢/.test(text) ? '丰巢'
    : /顺丰/.test(text) ? '顺丰' : /中通/.test(text) ? '中通' : /京东/.test(text) ? '京东' : null;
  return { code, place, carrier, text: text.trim() };
}
