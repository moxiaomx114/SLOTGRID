/**
 * 《时隙协议 SLOTGRID》阶段 3 纯领域引擎：
 * - L3 原子记忆治理（硬锁 <= 15 条 / <= 350 字、同主题以新覆旧、角色严格隔离、零 AUDITOR 注入）
 * - L2 情景样本去极值校准与 4 环进化提案生成（自动剔除 isIncident 突发样本与 >2.5× / <0.3× 离群值）
 * - 人工审核采纳生效器（未经用户点击采纳绝不改写真值）
 */

import {
  MEMORY_GUARDRAILS,
  type CampusProfileV2,
  type EpisodicSample,
  type EpisodicSampleKind,
  type EpisodicSampleSummary,
  type EvolutionProposal,
  type L3AtomicMemory,
  type MemoryScope,
  type MobilityProfile,
} from './contracts.ts';
import { classifyEpisodicOutlier, ratioToSpeed, speedToRatio, upsertMobilityProfile } from './mobility-v2.ts';
import { queueBucketAtMinute } from './queue-buckets.ts';

export type QueueBucketKey = 'normal' | 'lunch' | 'evening';

export type L3BudgetSummary = {
  count: number;
  maxCount: number;
  chars: number;
  maxChars: number;
};

export type UpsertL3MemoryInput = {
  id?: string;
  scope: MemoryScope;
  topicKey: string;
  text: string;
  updatedAt?: string;
};

export function summarizeL3Budget(memories: readonly L3AtomicMemory[]): L3BudgetSummary {
  const chars = memories.reduce((sum, item) => sum + item.text.length, 0);
  return {
    count: memories.length,
    maxCount: MEMORY_GUARDRAILS.L3_MAX_ITEMS,
    chars,
    maxChars: MEMORY_GUARDRAILS.L3_MAX_TOTAL_CHARS,
  };
}

export function upsertL3Memory(
  memories: readonly L3AtomicMemory[],
  input: UpsertL3MemoryInput,
): L3AtomicMemory[] {
  const topicKey = input.topicKey.trim();
  const cleanText = input.text.trim();
  if (!topicKey || !cleanText) {
    throw new Error('长期记忆的主题键和内容不能为空。');
  }
  const timestamp = input.updatedAt ?? new Date().toISOString();
  const cappedText = cleanText.slice(0, MEMORY_GUARDRAILS.L3_MAX_TOTAL_CHARS);
  const existing = memories.find((item) => item.scope === input.scope && item.topicKey === topicKey);
  const nextEntry: L3AtomicMemory = {
    id: input.id?.trim() || existing?.id || `l3-${input.scope.toLowerCase()}-${topicKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    scope: input.scope,
    topicKey,
    text: cappedText,
    updatedAt: timestamp,
  };
  const merged = [
    nextEntry,
    ...memories.filter((item) => !(item.scope === input.scope && item.topicKey === topicKey) && item.id !== nextEntry.id),
  ];

  // 按最新优先排序，保证新事实覆旧，并严格守住 15 条与 350 字双上限
  merged.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const bounded: L3AtomicMemory[] = [];
  let usedChars = 0;
  for (const item of merged) {
    if (bounded.length >= MEMORY_GUARDRAILS.L3_MAX_ITEMS) break;
    if (usedChars + item.text.length > MEMORY_GUARDRAILS.L3_MAX_TOTAL_CHARS) {
      if (bounded.length === 0) {
        bounded.push({ ...item, text: item.text.slice(0, MEMORY_GUARDRAILS.L3_MAX_TOTAL_CHARS) });
        usedChars = bounded[0].text.length;
      }
      continue;
    }
    bounded.push(item);
    usedChars += item.text.length;
  }
  return bounded;
}

export function removeL3Memory(memories: readonly L3AtomicMemory[], id: string): L3AtomicMemory[] {
  return memories.filter((item) => item.id !== id);
}

export function clearL3Memories(): L3AtomicMemory[] {
  return [];
}

/** 去极值均值：样本 >= 5 条时剔除最高与最低各 1 条，3~4 条取算术均值 */
export function computeTrimmedMean(values: readonly number[]): number {
  const valid = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (valid.length === 0) return 0;
  const slice = valid.length >= 5 ? valid.slice(1, -1) : valid;
  return slice.reduce((sum, v) => sum + v, 0) / slice.length;
}

export function filterValidCalibrationSamples(samples: readonly EpisodicSample[]): {
  valid: EpisodicSample[];
  excludedIncidents: number;
  excludedOutliers: number;
} {
  const valid: EpisodicSample[] = [];
  let excludedIncidents = 0;
  let excludedOutliers = 0;
  for (const sample of samples) {
    if (sample.isIncident || ['timeout', 'interrupted', 'unknown'].includes(sample.completionState ?? '')) {
      excludedIncidents += 1;
      continue;
    }
    const outlier = sample.isOutlier || classifyEpisodicOutlier(sample.expectedMin, sample.actualMin, sample.completionState);
    if (outlier) {
      excludedOutliers += 1;
      continue;
    }
    valid.push(sample);
  }
  return { valid, excludedIncidents, excludedOutliers };
}

/** 汇总指定校区的 L2 情景样本明细（含分类计数、隔离统计及近期样本列表） */
export function summarizeEpisodicSamples(
  samples: readonly EpisodicSample[],
  campusId: string,
): EpisodicSampleSummary {
  const campusSamples = samples
    .filter((sample) => sample.campusId === campusId)
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  const { valid, excludedIncidents, excludedOutliers } = filterValidCalibrationSamples(campusSamples);
  const byKind: Record<EpisodicSampleKind, number> = {
    travel: 0,
    handle: 0,
    queue: 0,
    negotiate: 0,
    focus: 0,
  };
  for (const sample of campusSamples) {
    if (sample.kind in byKind) byKind[sample.kind] += 1;
  }
  return {
    campusId,
    campusTotal: campusSamples.length,
    campusValid: valid.length,
    totalCount: samples.length,
    excludedIncidents,
    excludedOutliers,
    byKind,
    recent: campusSamples.slice(0, 12),
  };
}

function queueBucketFromIso(iso: string): QueueBucketKey {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'normal';
  return queueBucketAtMinute(date.getHours() * 60 + date.getMinutes());
}

function bucketLabel(bucket: QueueBucketKey): string {
  return bucket === 'lunch' ? '午高峰' : bucket === 'evening' ? '晚高峰' : '平时段';
}

export function buildPlaceAliasProposal(
  campus: CampusProfileV2,
  nodeId: string,
  alias: string,
  nowIso = new Date().toISOString(),
): EvolutionProposal | null {
  const cleanAlias = alias.trim();
  const node = campus.nodes.find((item) => item.id === nodeId);
  if (!node || !cleanAlias || node.name === cleanAlias || node.aliases.includes(cleanAlias)) {
    return null;
  }
  return {
    id: `prop-alias-${campus.id}-${node.id}-${cleanAlias}`,
    kind: 'place_alias',
    title: `新增建筑俗称别名 · ${node.name}`,
    sourceSummary: `检测到高频口语称呼「${cleanAlias}」对应 ${node.name}`,
    diffPreview: `${node.name} 别名：+${cleanAlias}`,
    payloadJson: JSON.stringify({ campusId: campus.id, nodeId: node.id, alias: cleanAlias }),
    status: 'pending',
    createdAt: nowIso,
    resolvedAt: null,
  };
}

export function generateEvolutionProposalsFromSamples(params: {
  campus: CampusProfileV2;
  mobilityProfiles: readonly MobilityProfile[];
  samples: readonly EpisodicSample[];
  existingProposals: readonly EvolutionProposal[];
  nowIso?: string;
}): EvolutionProposal[] {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const campusSamples = params.samples.filter((s) => s.campusId === params.campus.id);
  const { valid, excludedIncidents, excludedOutliers } = filterValidCalibrationSamples(campusSamples);
  const existingPayloads = new Set(params.existingProposals.map((item) => `${item.kind}|${item.payloadJson}`));
  const created: EvolutionProposal[] = [];

  // 环 1：通行速度 / 耗时倍率校准（>= 3 次有效行程采样且偏差 >= 10%）
  const travelByMobility = new Map<string, EpisodicSample[]>();
  for (const sample of valid) {
    if (sample.kind !== 'travel' || !sample.mobilityId || sample.expectedMin <= 0) continue;
    travelByMobility.set(sample.mobilityId, [...(travelByMobility.get(sample.mobilityId) ?? []), sample]);
  }
  for (const [mobilityId, group] of travelByMobility) {
    if (group.length < MEMORY_GUARDRAILS.MIN_CALIBRATION_SAMPLES) continue;
    const profile = params.mobilityProfiles.find((item) => item.id === mobilityId);
    if (!profile) continue;
    const multipliers = group.map((s) => s.actualMin / s.expectedMin);
    const meanFactor = computeTrimmedMean(multipliers);
    if (Math.abs(meanFactor - 1) < 0.1) continue;
    const nextRatio = Math.max(0.15, Math.min(2.5, Number((profile.ratio * meanFactor).toFixed(3))));
    const nextSpeedKmh = Number(ratioToSpeed(nextRatio).toFixed(1));
    if (Math.abs(nextSpeedKmh - profile.speedKmh) < 0.2) continue;
    const payloadJson = JSON.stringify({ mobilityId, nextRatio, nextSpeedKmh });
    if (existingPayloads.has(`speed_calibration|${payloadJson}`)) continue;
    const excludedNote = excludedIncidents + excludedOutliers > 0
      ? `（已剔除 ${excludedOutliers} 次离群 / ${excludedIncidents} 次突发）`
      : '';
    created.push({
      id: `prop-speed-${mobilityId}-${nextSpeedKmh}`,
      kind: 'speed_calibration',
      title: `${profile.name}速度校准建议`,
      sourceSummary: `近 ${group.length} 次有效实测${excludedNote}`,
      diffPreview: `${profile.name}：${profile.speedKmh} km/h → ${nextSpeedKmh} km/h（倍率 ${profile.ratio.toFixed(2)} → ${nextRatio.toFixed(2)}）`,
      payloadJson,
      status: 'pending',
      createdAt: nowIso,
      resolvedAt: null,
    });
  }

  // 环 2：3 桶高峰排队基线修正（>= 3 次同点位同桶排队采样且偏差 >= 2 分钟）
  const queueByNodeBucket = new Map<string, EpisodicSample[]>();
  for (const sample of valid) {
    if (sample.kind !== 'queue' || !sample.toNodeId) continue;
    const bucket = queueBucketFromIso(sample.recordedAt);
    const key = `${sample.toNodeId}|${bucket}`;
    queueByNodeBucket.set(key, [...(queueByNodeBucket.get(key) ?? []), sample]);
  }
  for (const [key, group] of queueByNodeBucket) {
    if (group.length < MEMORY_GUARDRAILS.MIN_CALIBRATION_SAMPLES) continue;
    const [nodeId, bucket] = key.split('|') as [string, QueueBucketKey];
    const node = params.campus.nodes.find((item) => item.id === nodeId);
    if (!node) continue;
    const observedMin = Math.max(0, Math.round(computeTrimmedMean(group.map((s) => s.actualMin))));
    const currentMin = node.queueBuckets?.[bucket] ?? Math.round(computeTrimmedMean(group.map((s) => s.expectedMin)));
    if (Math.abs(observedMin - currentMin) < 2) continue;
    const payloadJson = JSON.stringify({ campusId: params.campus.id, nodeId, bucket, minutes: observedMin });
    if (existingPayloads.has(`peak_queue|${payloadJson}`)) continue;
    created.push({
      id: `prop-queue-${nodeId}-${bucket}-${observedMin}`,
      kind: 'peak_queue',
      title: `${node.name}${bucketLabel(bucket)}排队修正`,
      sourceSummary: `近 ${group.length} 次${bucketLabel(bucket)}实测打卡记录`,
      diffPreview: `${node.name}（${bucketLabel(bucket)}）：${currentMin} 分 → ${observedMin} 分`,
      payloadJson,
      status: 'pending',
      createdAt: nowIso,
      resolvedAt: null,
    });
  }

  // 环 3：长期偷懒/排程习惯提炼（>= 3 次协商减负记录 → 写入 L3 PLANNER 偏好）
  const negotiateSamples = valid.filter((s) => s.kind === 'negotiate');
  if (negotiateSamples.length >= MEMORY_GUARDRAILS.MIN_CALIBRATION_SAMPLES) {
    const avgRatio = computeTrimmedMean(negotiateSamples.map((s) => (s.expectedMin > 0 ? s.actualMin / s.expectedMin : 0.65)));
    const recommendedText = avgRatio <= 0.6
      ? '连续减负偏好：单日排程默认采用松弛留白档（≤50%）并优先保护下午休息窗'
      : '均衡排程偏好：单日连续高强度任务不超过 2 块，长任务优先拆分为 30–45 分钟';
    const payloadJson = JSON.stringify({
      scope: 'PLANNER',
      topicKey: 'negotiated_load_preference',
      text: recommendedText,
    });
    if (!existingPayloads.has(`schedule_habit|${payloadJson}`)) {
      created.push({
        id: `prop-habit-load-${Math.round(avgRatio * 100)}`,
        kind: 'schedule_habit',
        title: '排程留白与拆块习惯提炼',
        sourceSummary: `基于近 ${negotiateSamples.length} 次偷懒协商采纳规律`,
        diffPreview: `写入 L3 [PLANNER]：${recommendedText}`,
        payloadJson,
        status: 'pending',
        createdAt: nowIso,
        resolvedAt: null,
      });
    }
  }

  // 环 4：同类专注时长反馈写入估算偏好。
  const focusByType = new Map<string, EpisodicSample[]>();
  for (const sample of valid) {
    if (sample.kind !== 'focus' || !sample.taskType) continue;
    const group = focusByType.get(sample.taskType) ?? [];
    group.push(sample);
    focusByType.set(sample.taskType, group);
  }
  for (const [taskType, group] of focusByType) {
    if (group.length < MEMORY_GUARDRAILS.MIN_CALIBRATION_SAMPLES) continue;
    const factor = computeTrimmedMean(group.map((sample) => sample.actualMin / sample.expectedMin));
    if (Math.abs(factor - 1) + 1e-9 < 0.15) continue;
    const multiplier = factor.toFixed(2);
    const text = '估算校准[' + taskType + ']：实际耗时约为预估的 ' + multiplier + 'x';
    const payloadJson = JSON.stringify({ scope: 'ESTIMATOR', topicKey: 'focus_duration_' + taskType, text });
    if (existingPayloads.has('schedule_habit|' + payloadJson)) continue;
    created.push({
      id: 'prop-focus-' + taskType + '-' + multiplier,
      kind: 'schedule_habit', title: '专注时长校准建议', sourceSummary: '基于 ' + group.length + ' 次同类有效专注',
      diffPreview: text, payloadJson, status: 'pending', createdAt: nowIso, resolvedAt: null,
    });
  }

  return created;
}

export function applyAcceptedEvolutionProposal(
  proposal: EvolutionProposal,
  state: {
    campus: CampusProfileV2;
    mobilityProfiles: readonly MobilityProfile[];
    l3Memories: readonly L3AtomicMemory[];
  },
  nowIso = new Date().toISOString(),
): {
  campus: CampusProfileV2;
  mobilityProfiles: MobilityProfile[];
  l3Memories: L3AtomicMemory[];
} {
  let campus = state.campus;
  let mobilityProfiles = [...state.mobilityProfiles];
  let l3Memories = [...state.l3Memories];
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(proposal.payloadJson) as Record<string, unknown>;
  } catch {
    return { campus, mobilityProfiles, l3Memories };
  }

  if (proposal.kind === 'speed_calibration') {
    const mobilityId = typeof payload.mobilityId === 'string' ? payload.mobilityId : '';
    const nextRatio = typeof payload.nextRatio === 'number' ? payload.nextRatio : NaN;
    const target = mobilityProfiles.find((item) => item.id === mobilityId);
    const nextSpeed = typeof payload.nextSpeedKmh === 'number' ? payload.nextSpeedKmh : Number(ratioToSpeed(nextRatio).toFixed(1));
    if (target && Number.isFinite(nextSpeed) && nextSpeed > 0) {
      mobilityProfiles = upsertMobilityProfile(mobilityProfiles, {
        ...target,
        ratio: speedToRatio(nextSpeed),
        speedKmh: nextSpeed,
      });
    }
  } else if (proposal.kind === 'peak_queue') {
    const nodeId = typeof payload.nodeId === 'string' ? payload.nodeId : '';
    const bucket = payload.bucket as QueueBucketKey;
    const minutes = typeof payload.minutes === 'number' ? Math.max(0, Math.round(payload.minutes)) : NaN;
    if (nodeId && ['normal', 'lunch', 'evening'].includes(bucket) && Number.isFinite(minutes)) {
      campus = {
        ...campus,
        updatedAt: nowIso,
        nodes: campus.nodes.map((node) => {
          if (node.id !== nodeId) return node;
          const prev = node.queueBuckets ?? { normal: 3, lunch: 8, evening: 6 };
          const nextBuckets = { ...prev, [bucket]: minutes };
          return {
            ...node,
            queueBuckets: nextBuckets,
            peakQueue: `${bucketLabel(bucket)} ${minutes}m`,
          };
        }),
      };
    }
  } else if (proposal.kind === 'schedule_habit') {
    const scope = payload.scope as MemoryScope;
    const topicKey = typeof payload.topicKey === 'string' ? payload.topicKey : '';
    const text = typeof payload.text === 'string' ? payload.text : '';
    if (['SUPERVISOR', 'MAPPER', 'ESTIMATOR', 'PLANNER'].includes(scope) && topicKey && text) {
      l3Memories = upsertL3Memory(l3Memories, { scope, topicKey, text, updatedAt: nowIso });
    }
  } else if (proposal.kind === 'place_alias') {
    const nodeId = typeof payload.nodeId === 'string' ? payload.nodeId : '';
    const alias = typeof payload.alias === 'string' ? payload.alias.trim() : '';
    if (nodeId && alias) {
      campus = {
        ...campus,
        updatedAt: nowIso,
        nodes: campus.nodes.map((node) => (node.id === nodeId && !node.aliases.includes(alias)
          ? { ...node, aliases: [...node.aliases, alias] }
          : node)),
      };
    }
  }

  return { campus, mobilityProfiles, l3Memories };
}
