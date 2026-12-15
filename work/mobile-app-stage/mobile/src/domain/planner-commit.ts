import type { EpisodicSample, ScheduledBlock, UnifiedEvent } from './contracts.ts';

export const PLANNER_DRAFT_TTL_MS = 15 * 60_000;

export function requirePlannerDraft<T extends { campusId: string; createdAt: number }>(
  draft: T | null, suppliedId: unknown, draftId: string | undefined, campusId: string, activeCampusId: string, now = Date.now(),
): T {
  if (!draft || !draftId || suppliedId !== draftId || campusId !== activeCampusId
    || draft.campusId !== activeCampusId || now - draft.createdAt >= PLANNER_DRAFT_TTL_MS) {
    throw new Error('草案缺失、已过期或校区已切换，请重新生成预览。');
  }
  return draft;
}

export function enforcePlannerAudit(...results: { ddlLocked: boolean; issues: readonly string[] }[]): void {
  const blocked = results.find(({ ddlLocked, issues }) => ddlLocked || issues.length);
  if (blocked) throw new Error('Tier 3 审计已拦截：' + (blocked.issues[0] ?? '调整会超过硬截止时间。'));
}

export function affectedPlannerDates(before: ScheduledBlock[], after: ScheduledBlock[]): string[] {
  const original = new Set(before);
  const final = new Set(after);
  return [...new Set([
    ...before.filter((block) => !final.has(block)).map((block) => block.date),
    ...after.filter((block) => !original.has(block)).map((block) => block.date),
  ])].sort();
}

type NegotiationSample = Omit<EpisodicSample, 'isOutlier'> & { isOutlier?: boolean };

export async function persistNegotiation(
  plan: { events: UnifiedEvent[]; dates: string[]; blocks: ScheduledBlock[]; campusId: string },
  sample: NegotiationSample,
  store: {
    upsertEventV2: (event: UnifiedEvent) => Promise<void>;
    syncDateBlocksV2: (date: string, blocks: ScheduledBlock[], expectedCampusId?: string) => Promise<ScheduledBlock[]>;
    recordEpisodicSampleV2: (sample: NegotiationSample) => Promise<unknown>;
  },
) {
  for (const event of plan.events) await store.upsertEventV2(event);
  const savedByDate: ScheduledBlock[] = [];
  for (const date of plan.dates) {
    const blocks = await store.syncDateBlocksV2(date, plan.blocks.filter((block) => block.date === date), plan.campusId);
    savedByDate.push(...blocks);
  }
  await store.recordEpisodicSampleV2(sample);
  return savedByDate;
}
