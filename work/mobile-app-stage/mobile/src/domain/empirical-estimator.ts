import type { CampusProfileV2, EpisodicSample } from './contracts.ts';
import { filterValidCalibrationSamples } from './evolution-v2.ts';

export type EmpiricalDurationEstimate = {
  p50Min: number;
  p80Min: number;
  p90Min: number;
  rawCount: number;
  effectiveCount: number;
  uncertainty: number | null;
  sourceLevel: 'route' | 'task' | 'mobility' | 'baseline';
  fallbackReason: string | null;
  modelVersion: string;
};

export type EmpiricalDurationInput = {
  campus: CampusProfileV2;
  samples: readonly EpisodicSample[];
  fromNodeId?: string | null;
  toNodeId?: string | null;
  taskPrototypeKey?: string;
  mobilityId: string;
  environment?: string;
  policyVersion?: string;
  baselineMin?: number;
  kappa?: number;
};

function quantile(values: readonly number[], percentile: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(percentile * sorted.length) - 1)];
}

function round6(value: number): number {
  return Math.floor(value * 1_000_000 + 0.5) / 1_000_000;
}

function campusBaseline(campus: CampusProfileV2, fromId: string | null | undefined, toId: string | null | undefined, mobilityId: string): number {
  if (!fromId || !toId || fromId === toId) return 0;
  const queue: Array<{ id: string; minutes: number }> = [{ id: fromId, minutes: 0 }];
  const best = new Map<string, number>([[fromId, 0]]);
  while (queue.length) {
    queue.sort((a, b) => a.minutes - b.minutes);
    const current = queue.shift()!;
    if (current.id === toId) return current.minutes;
    for (const edge of campus.edges) {
      if (edge.attr === 'blocked' || (edge.attr === 'stairs' && ['bike', 'ebike'].includes(mobilityId))) continue;
      const next = edge.from === current.id ? edge.to : edge.to === current.id ? edge.from : null;
      if (!next) continue;
      const walkMin = Number(edge.walkMin) || 0;
      const bikeSpeed = campus.edges.length ? 13.5 : 13.5;
      const minutes = mobilityId === 'walk' || mobilityId === 'snow' ? walkMin
        : (Number(edge.bikeMin) || walkMin * 4.8 / bikeSpeed);
      const candidate = current.minutes + minutes;
      if (candidate < (best.get(next) ?? Infinity)) {
        best.set(next, candidate);
        queue.push({ id: next, minutes: candidate });
      }
    }
  }
  return 0;
}

export function estimateEmpiricalDuration(input: EmpiricalDurationInput): EmpiricalDurationEstimate {
  const modelVersion = `empirical-v1${input.policyVersion ? `:${input.policyVersion}` : ''}`;
  const baseline = Math.max(0, input.baselineMin ?? campusBaseline(input.campus, input.fromNodeId, input.toNodeId, input.mobilityId));
  const { valid } = filterValidCalibrationSamples(input.samples);
  const matching = valid.filter((sample) => sample.mobilityId === input.mobilityId
    && (input.fromNodeId && input.toNodeId
      ? sample.kind === 'travel' && sample.fromNodeId === input.fromNodeId && sample.toNodeId === input.toNodeId
      : Boolean(input.taskPrototypeKey) && sample.taskPrototypeKey === input.taskPrototypeKey));
  const routeSamples = matching.filter((sample) => sample.kind === 'travel');
  const taskSamples = matching.filter((sample) => sample.kind !== 'travel');
  const selected = routeSamples.length ? routeSamples : taskSamples;
  if (!selected.length || baseline <= 0) {
    const roundedBaseline = round6(baseline);
    return { p50Min: roundedBaseline, p80Min: roundedBaseline, p90Min: roundedBaseline, rawCount: 0, effectiveCount: 0,
      uncertainty: baseline > 0 ? 1 : null, sourceLevel: 'baseline', fallbackReason: baseline > 0 ? 'no-valid-matching-samples' : 'no-baseline-route', modelVersion };
  }
  const residuals = selected.map((sample) => sample.actualMin / Math.max(0.5, sample.expectedMin));
  const effectiveCount = residuals.length;
  const alpha = effectiveCount / (effectiveCount + Math.max(0.1, input.kappa ?? 3));
  const shrink = (percentile: number) => round6(baseline * (1 + alpha * (quantile(residuals, percentile) - 1)));
  return {
    p50Min: shrink(0.5), p80Min: shrink(0.8), p90Min: shrink(0.9), rawCount: selected.length,
    effectiveCount, uncertainty: round6(1 / Math.sqrt(effectiveCount)),
    sourceLevel: routeSamples.length ? 'route' : taskSamples.length ? 'task' : 'mobility',
    fallbackReason: null, modelVersion,
  };
}
