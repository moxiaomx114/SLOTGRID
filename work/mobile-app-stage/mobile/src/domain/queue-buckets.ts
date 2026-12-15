import type { CampusNodeV2 } from './contracts.ts';

export function queueBucketAtMinute(atMin: number): 'normal' | 'lunch' | 'evening' {
  if (atMin >= 680 && atMin <= 820) return 'lunch';
  if (atMin >= 1020 && atMin <= 1170) return 'evening';
  return 'normal';
}

export function resolveNodeQueueMinutes(node: Pick<CampusNodeV2, 'queueBuckets'> | undefined, atMin: number, fallback = 0): number {
  const estimate = node?.queueBuckets?.[queueBucketAtMinute(atMin)];
  return typeof estimate === 'number' && Number.isFinite(estimate) && estimate >= 0 ? estimate : fallback;
}
