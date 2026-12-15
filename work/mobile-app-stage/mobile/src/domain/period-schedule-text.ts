export type RecognizedPeriod = { period: number; startTime: string; endTime: string };
export type RecognizedPeriodSchedule = {
  name: string;
  periods: RecognizedPeriod[];
  morningCount: number;
  afternoonCount: number;
  eveningCount: number;
  winterOffsetMin: number;
  summary: string;
};

function minutesOfDay(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours <= 23 && minutes <= 59 ? hours * 60 + minutes : null;
}

function clockText(hours: number, minutes: number): string {
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function classifyPeriods(periods: RecognizedPeriod[]): Pick<RecognizedPeriodSchedule, 'morningCount' | 'afternoonCount' | 'eveningCount'> {
  return periods.reduce((counts, period) => {
    const start = minutesOfDay(period.startTime)!;
    if (start < 12 * 60) counts.morningCount += 1;
    else if (start < 18 * 60) counts.afternoonCount += 1;
    else counts.eveningCount += 1;
    return counts;
  }, { morningCount: 0, afternoonCount: 0, eveningCount: 0 });
}

function winterOffsetFromText(rawText: string): number {
  const patterns = [
    /冬令时.{0,32}?(?:提前|前移)\s*(\d{1,2})\s*分钟/u,
    /(?:提前|前移)\s*(\d{1,2})\s*分钟.{0,32}?冬令时/u,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(rawText);
    if (match) return Math.min(90, Number(match[1]));
  }
  return 0;
}

function scheduleSummary(periods: RecognizedPeriod[], winterOffsetMin: number): string {
  const counts = classifyPeriods(periods);
  const sections = [counts.morningCount, counts.afternoonCount, counts.eveningCount].join('+');
  return `识别到 ${periods.length} 节（${sections}），冬令时下午及晚间提前 ${winterOffsetMin} 分钟`;
}

function makeSchedule(
  periods: RecognizedPeriod[],
  name: string,
  winterOffsetMin: number,
): RecognizedPeriodSchedule {
  return {
    name,
    periods,
    ...classifyPeriods(periods),
    winterOffsetMin,
    summary: scheduleSummary(periods, winterOffsetMin),
  };
}

export function parsePeriodScheduleTextLocal(rawText: string, campusName = '学校'): RecognizedPeriodSchedule {
  if (typeof rawText !== 'string' || !rawText.trim()) throw new Error('请粘贴学校作息时间表文本。');
  const normalizedText = rawText.normalize('NFKC');
  const rangePattern = /(?<!\d)(\d{1,2}):(\d{2})\s*[-–—−~至到]\s*(\d{1,2}):(\d{2})(?!\d)/gu;
  const periods: RecognizedPeriod[] = [];
  let previousEnd = -1;
  let previousMatchEnd = 0;
  for (const match of normalizedText.matchAll(rangePattern)) {
    const label = normalizedText.slice(previousMatchEnd, match.index).split(/[\n,;。|]/u).at(-1)?.trim() ?? '';
    previousMatchEnd = match.index + match[0].length;
    if (/(?:午休|午餐|用餐|课间(?:休息|操)?|晚餐|休息|早操|升旗)[\s:()]*$/u.test(label)) continue;
    const startTime = clockText(Number(match[1]), Number(match[2]));
    const endTime = clockText(Number(match[3]), Number(match[4]));
    const start = minutesOfDay(startTime);
    const end = minutesOfDay(endTime);
    if (start === null || end === null || start >= end || start < previousEnd) continue;
    periods.push({ period: periods.length + 1, startTime, endTime });
    previousEnd = end;
  }
  if (periods.length < 4 || periods.length > 16) {
    throw new Error(`本地识别到 ${periods.length} 个有效时间段，需要至少 4 节且不超过 16 节。`);
  }
  const winterOffsetMin = winterOffsetFromText(normalizedText);
  return makeSchedule(periods, `${campusName.trim() || '学校'}作息表`, winterOffsetMin);
}

export function validatePeriodScheduleAgentOutput(
  value: unknown,
  campusName = '学校',
): RecognizedPeriodSchedule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('AI 返回的作息表不是有效对象，请改用本地识别。');
  }
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.periods)) throw new Error('AI 返回的作息表缺少逐节时间，请改用本地识别。');
  const periods: RecognizedPeriod[] = [];
  let previousEnd = -1;
  for (const item of raw.periods) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const period = item as Record<string, unknown>;
    if (typeof period.startTime !== 'string' || typeof period.endTime !== 'string') continue;
    const startTime = period.startTime.trim().padStart(5, '0');
    const endTime = period.endTime.trim().padStart(5, '0');
    const start = minutesOfDay(startTime);
    const end = minutesOfDay(endTime);
    if (start === null || end === null || start >= end || start < previousEnd) continue;
    periods.push({ period: periods.length + 1, startTime, endTime });
    previousEnd = end;
  }
  if (periods.length < 4 || periods.length > 16) {
    throw new Error(`AI 返回 ${periods.length} 个有效节次，需要至少 4 节且不超过 16 节，请改用本地识别。`);
  }
  const counts = classifyPeriods(periods);
  const countValue = (key: keyof typeof counts): number => {
    const candidate = raw[key];
    return typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 0
      ? candidate
      : counts[key];
  };
  const winterValue = raw.winterOffsetMin;
  const winterOffsetMin = typeof winterValue === 'number' && Number.isInteger(winterValue)
    ? Math.min(90, Math.max(0, winterValue))
    : 0;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `${campusName.trim() || '学校'}作息表`;
  const summary = typeof raw.summary === 'string' && raw.summary.trim()
    ? raw.summary.trim()
    : scheduleSummary(periods, winterOffsetMin);
  let morningCount = countValue('morningCount');
  let afternoonCount = countValue('afternoonCount');
  let eveningCount = countValue('eveningCount');
  if (morningCount + afternoonCount + eveningCount !== periods.length) {
    ({ morningCount, afternoonCount, eveningCount } = counts);
  }
  return { name, periods, morningCount, afternoonCount, eveningCount, winterOffsetMin, summary };
}
