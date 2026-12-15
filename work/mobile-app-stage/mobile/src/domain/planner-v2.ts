import { audit } from './planner.ts';
import type {
  AuditorInput, CampusProfileV2, EventCategory, EventPriority, L1NegotiationTurn, L3AtomicMemory,
  RestRules, ScheduledBlock, UnifiedEvent,
} from './contracts.ts';

export type PlannerGap = {
  id: string; date: string; startMin: number; endMin: number; nodeId?: string | null;
  usableStartMin?: number; usableEndMin?: number;
};
export type EstimatedEvent = Omit<UnifiedEvent, 'id'> & { id: string; tags: string[] };
export type ScheduleResult = {
  placedBlocks: ScheduledBlock[];
  deferredEventIds: string[];
  summary: { plannedMin: number; freeRestMin: number; fillRatio: number };
};
export type PlannerDiff = {
  kind: 'add' | 'split' | 'resize' | 'defer' | 'keep';
  eventId: string;
  date?: string;
  startMin?: number;
  endMin?: number;
  detail: string;
};
export type NegotiationInput = {
  events: UnifiedEvent[]; blocks: ScheduledBlock[]; gaps: PlannerGap[]; restRules: RestRules;
  l1History: L1NegotiationTurn[]; l3SupervisorMemories?: readonly L3AtomicMemory[]; nowDate?: Date; campus?: CampusProfileV2;
};
export type NegotiationResult = {
  reply: string; events: UnifiedEvent[]; blocks: ScheduledBlock[]; history: L1NegotiationTurn[];
  ddlLocked: boolean; diffSummary: string; diffs: PlannerDiff[];
  auditErrors: string[]; auditLatencyMs: number; planningLatencyMs: number;
};

function stableId(raw: string): string {
  let hash = 2166136261;
  for (const char of raw) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return `local-${(hash >>> 0).toString(16)}`;
}

function chineseNumber(value: string): number | null {
  if (/^\d+$/.test(value)) return Number(value);
  const digit: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (value === '十') return 10;
  const tenIndex = value.indexOf('十');
  if (tenIndex >= 0) return (tenIndex === 0 ? 1 : digit[value[0]] ?? 0) * 10 + (digit[value[tenIndex + 1]] ?? 0);
  return value.length === 1 ? digit[value] ?? null : null;
}

function minuteText(text: string): number | null {
  const chineseHours = '[一二两三四五六七八九十]+';
  const match = new RegExp(`(?:上午|下午|晚上|早上)?\\s*(\\d{1,2}|${chineseHours})(?::(\\d{2})|点(半|[一二两三四五六七八九十\\d]{1,2}分?)?|时)`).exec(text);
  if (!match) return null;
  let hour = chineseNumber(match[1]);
  if (hour === null) return null;
  const minute = match[3] === '半' ? 30 : match[2] ? Number(match[2])
    : match[3] ? chineseNumber(match[3].replace('分', '')) ?? 0 : 0;
  if (/下午|晚上/.test(match[0]) && hour < 12) hour += 12;
  if (/上午|早上/.test(match[0]) && hour === 12) hour = 0;
  return hour < 24 && minute < 60 ? hour * 60 + minute : null;
}

export function redactEventCredentials(raw: string): { text: string; credential: UnifiedEvent['credential'] } {
  let credential: UnifiedEvent['credential'] = { kind: 'plain', code: null, note: '' };
  const codes = new Set<string>();
  const labeled = /(取件码|取货码|取件号|取餐码|取餐号|预约码|预约号|验证码)(?:\s*(?:是|为))?\s*[:：#]?\s*([A-Za-z0-9]+(?:[-－–—][A-Za-z0-9]+)*)/gi;
  let text = raw.replace(labeled, (match, label: string, code: string) => {
    codes.add(code);
    if (credential.code === null) {
      const kind = /取餐/.test(label) ? 'food' : /预约/.test(label) ? 'booking' : /取件|取货/.test(label) ? 'pickup' : 'plain';
      credential = { kind, code, note: match };
    }
    return label + '[已脱敏凭证]';
  });
  for (const code of codes) text = text.split(code).join('[已脱敏凭证]');
  return { text, credential };
}

export function calibrateEstimationMinutes(minutes: number, category: EventCategory, memories: readonly L3AtomicMemory[]): number {
  const topicKey = 'focus_duration_' + category;
  const memory = memories.find((item) => item.scope === 'ESTIMATOR' && item.topicKey === topicKey);
  const match = memory?.text.match(/实际耗时约为预估的\s*(\d+(?:\.\d+)?)\s*[x×]/i);
  const factor = match ? Number(match[1]) : 1;
  const safeFactor = factor >= 0.3 && factor <= 2.5 ? factor : 1;
  return Math.max(5, Math.min(480, Math.round(minutes * safeFactor)));
}

export function estimateEventLocally(rawText: string, campus: string | CampusProfileV2, nowDate = new Date(), memories: readonly L3AtomicMemory[] = []): EstimatedEvent {
  const { text, credential } = redactEventCredentials(String(rawText ?? '').trim());
  const campusName = typeof campus === 'string' ? campus : campus.id;
  const category: EventCategory = /上课|课程|会议|预约|面试/.test(text) ? 'fixed'
    : /截止|ddl|交作业|提交|报告|论文|考试/i.test(text) ? 'ddl'
      : /习惯|每天|锻炼|阅读|背单词/.test(text) ? 'habit'
        : /取|拿|买|寄|快递|驿站|菜鸟|食堂|打印|办/.test(text) ? 'errand' : 'cycle';
  const durationMatch = /(?:约|大概|需要)?\s*(\d{1,3}|[一二两三四五六七八九十]+)\s*(?:分钟|min)/i.exec(text);
  const durationValue = durationMatch ? chineseNumber(durationMatch[1]) : null;
  const durationMin = durationValue !== null ? Math.max(5, Math.min(480, durationValue))
    : calibrateEstimationMinutes(category === 'fixed' ? 60 : category === 'ddl' ? 90 : category === 'errand' ? 30 : 45, category, memories);
  const priority: EventPriority = category === 'ddl' || category === 'fixed' || /急|马上|尽快/.test(text) ? 'HIGH'
    : /有空|不急|随便/.test(text) ? 'LOW' : 'MID';
  const placeName = /图书馆/.test(text) ? '图书馆' : /食堂|吃饭|午饭|晚饭/.test(text) ? '食堂'
    : /快递|取件/.test(text) ? '快递点' : /打印/.test(text) ? '打印店' : '';
  const nodes = typeof campus === 'string' ? [] : campus.nodes;
  const inferredNode = nodes.find((node) => [node.name, node.code, ...node.aliases]
    .some((alias) => alias && placeName && (alias.includes(placeName) || placeName.includes(alias))));
  const now = new Date(nowDate);
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dateWords = /今天|今晚|明天|后天|下周[一二三四五六日天]/;
  const hasExplicitDate = dateWords.test(text);
  const nextWeek = /下周([一二三四五六日天])/.exec(text);
  if (nextWeek) {
    const weekday = now.getDay() || 7;
    date.setDate(date.getDate() + 7 - weekday + ('一二三四五六日'.indexOf(nextWeek[1].replace('天', '日'))) + 1);
  } else if (/明天|后天/.test(text)) date.setDate(date.getDate() + (/后天/.test(text) ? 2 : 1));
  const time = minuteText(text.replace(/今晚/g, '晚上'));
  const deadlineIso = (category === 'ddl' && (time !== null || hasExplicitDate)
    || category === 'fixed' && hasExplicitDate && time !== null)
    ? new Date(date.getFullYear(), date.getMonth(), date.getDate(), Math.floor((time ?? 1439) / 60), (time ?? 1439) % 60).toISOString() : null;
  const title = text.replace(/^(请|帮我|我想|我要|安排|提醒我)\s*/, '')
    .replace(/[，,。.!！?？].*$/, '')
    .replace(/今天|今晚|明天|后天|下周[一二三四五六日天]/g, '')
    .replace(/(?:上午|下午|晚上|早上)\s*(?:\d{1,2}|[一二两三四五六七八九十]+)(?:点(?:半|[一二两三四五六七八九十\d]{1,2}分?)?|时|:\d{2})/g, '')
    .replace(/半小时(?:内|左右)?/g, '')
    .trim() || '待办事项';
  const tags = [...new Set([category, ...(placeName ? [placeName] : []), ...(deadlineIso ? ['deadline'] : []), ...(campusName ? [campusName] : [])])];
  return {
    id: stableId(`${campusName}|${rawText.trim()}`), title, category, durationMin, priority,
    nodeId: inferredNode?.id ?? null, placeName, deadlineText: deadlineIso ? text : null, deadlineIso,
    fixedStartMin: category === 'fixed' ? time : null, fixedEndMin: category === 'fixed' && time !== null ? Math.min(1440, time + durationMin) : null,
    credential,
    completed: false, aiEstimated: true, createdAt: now.toISOString(), updatedAt: now.toISOString(), tags,
  };
}

export type CycleWindowOptions = {
  range: '3d' | '7d' | 'rest_of_week' | 'weekdays';
  weekdays?: number[];
  timesPerWeek?: number;
  timePref?: 'any' | 'morning' | 'afternoon' | 'evening';
  anchorSameTime?: boolean;
  startDate?: string;
};

export type MultiDayCycleSlot = {
  date: string;
  weekdayLabel: string;
  selectedSlot: { gapId: string; startMin: number; endMin: number } | null;
  alternatives: Array<{ gapId: string; startMin: number; endMin: number }>;
  skippedReason?: string;
  auditIssues: string[];
};

export type NaturalPlanCommand = {
  action: 'create_and_schedule' | 'reorder_priority';
  events: EstimatedEvent[];
  orderConstraints: Array<{ eventId: string; orderRank: number; dependsOnPrevious: boolean }>;
  cycleOptions: CycleWindowOptions | null;
  redactedText: string;
};

export function parseNaturalPlanCommand(
  rawText: string,
  campus: CampusProfileV2,
  existingEvents: readonly UnifiedEvent[],
  nowDate = new Date(),
  l3Memories: readonly L3AtomicMemory[] = [],
): NaturalPlanCommand {
  const redactedText = redactEventCredentials(String(rawText ?? '')).text;
  const clauses = redactedText.split(/(?:[，,；;。.!！]+|然后|接着|随后|另外|再(?=去|做|写|到|拿|买|寄|安排|跑|练习))/)
    .map((clause) => clause.trim()).filter(Boolean);
  const existingMatches = existingEvents.filter((event) => !event.completed
    && clauses.some((clause) => clause.includes(event.title)));
  if ((existingMatches.length >= 2 || (existingMatches.length === 1 && /最优先|优先级|排前面/.test(redactedText)))
    && !/新建|新增|添加|创建/.test(redactedText)) {
    const matchedInTextOrder = existingMatches.slice().sort((left, right) =>
      redactedText.indexOf(left.title) - redactedText.indexOf(right.title));
    const ordered = [...matchedInTextOrder, ...existingEvents.filter((event) => !event.completed && !existingMatches.includes(event))];
    return { action: 'reorder_priority', events: [], orderConstraints: ordered.map((event, index) => ({
      eventId: event.id, orderRank: index + 1, dependsOnPrevious: index > 0,
    })), cycleOptions: null, redactedText };
  }

  const parsed = clauses.map((clause, index) => {
    const estimate = estimateEventLocally(clause, campus, nowDate, l3Memories);
    const node = campus.nodes.find((item) => [item.name, item.code, ...item.aliases]
      .some((alias) => alias && clause.includes(alias)));
    const recurring = /每周|本周|这周|未来\s*[三3七7]|接下来\s*[三3七7]|周[一二三四五六日天]/.test(clause);
    const weekdays = [...new Set([...clause.matchAll(/周([一二三四五六日天])/g)]
      .map((match) => '一二三四五六日'.indexOf(match[1] === '天' ? '日' : match[1]) + 1).filter((day) => day > 0))];
    const range: CycleWindowOptions['range'] = /本周|这周/.test(clause) ? 'rest_of_week'
      : weekdays.length ? 'weekdays' : /未来\s*(?:3|三)\s*天|接下来\s*(?:3|三)\s*天/.test(clause) ? '3d' : '7d';
    const times = /(?:每周\s*)?([0-9一二两三四五六七八九十]+)\s*次/.exec(clause);
    const timePref: NonNullable<UnifiedEvent['recurrence']>['timePref'] = /早上|上午|早晨|早起/.test(clause) ? 'morning'
      : /中午|下午/.test(clause) ? 'afternoon' : /晚上|傍晚/.test(clause) ? 'evening' : 'any';
    const durationMatch = /(?:每次|每回)\s*(\d{1,3}|[一二两三四五六七八九十]+)\s*(?:分钟|min|分)/i.exec(clause);
    const recurringEstimate = durationMatch ? Math.max(5, Math.min(480, chineseNumber(durationMatch[1]) ?? estimate.durationMin)) : estimate.durationMin;
    const title = estimate.title.replace(/^(?:先|再|然后|接着|随后|另外|去|到)\s*/, '')
      .replace(/(?:每周\s*)?[0-9一二两三四五六七八九十]+\s*次|(?:(?:每次|每回)\s*)?(?:\d{1,3}|[一二两三四五六七八九十]+)\s*(?:分钟|min|分)|(?:未来|接下来)\s*(?:3|三|7|七)\s*天|本周剩余|这周剩余|每周|这周|本周/g, '')
      .replace(/(?:(?:取件码|取货码|取件号|取餐码|取餐号|预约码|预约号|验证码)\s*)?\[已脱敏凭证\]/g, '')
      .trim() || estimate.title;
    const priorityText = /(?:最优先|优先级最高)/.test(clause) ? 'HIGH'
      : /(?:低优先|不急)/.test(clause) ? 'LOW' : /(?:高优先|优先处理|优先)/.test(clause) ? 'HIGH' : estimate.priority;
    const event: EstimatedEvent = { ...estimate, title, nodeId: node?.id ?? estimate.nodeId,
      placeName: node?.name ?? estimate.placeName, durationMin: recurringEstimate, priority: priorityText,
      orderRank: index + 1, dependsOnPrevious: index > 0,
      ...(recurring ? { recurrence: { range, weekdays, timesPerWeek: times ? chineseNumber(times[1]) ?? Number(times[1]) : undefined,
        timePref, anchorSameTime: /固定同一时段|同一时间|尽量固定/.test(clause) } } : {}) };
    return event;
  });
  const prioritySubject = /(.+?)(?:最优先|优先级最高)/.exec(redactedText)?.[1]?.trim();
  if (prioritySubject) {
    const event = parsed.find((item) => prioritySubject.includes(item.title) || item.title.includes(prioritySubject));
    if (event) event.priority = 'HIGH';
  }
  const events = parsed.map((item) => ({ ...item, id: stableId(`${campus.id}|${redactedText}|${item.orderRank}`) }));
  const firstCycle = events.find((event) => event.recurrence);
  return {
    action: 'create_and_schedule', events,
    orderConstraints: events.map(({ id, orderRank = 1, dependsOnPrevious = false }) => ({ eventId: id, orderRank, dependsOnPrevious })),
    cycleOptions: firstCycle?.recurrence ?? null, redactedText,
  };
}

export function planMultiDayCycleWindows(
  event: UnifiedEvent,
  options: CycleWindowOptions,
  gapsByDate: readonly PlannerGap[],
  existingBlocks: readonly ScheduledBlock[],
  restRules: RestRules,
  campus: CampusProfileV2,
  l3Memories: readonly L3AtomicMemory[] = [],
): MultiDayCycleSlot[] {
  const rules = applyPlannerL3Preferences(restRules, l3Memories);
  const today = options.startDate ?? formatLocalDate(new Date());
  const start = new Date(`${today}T12:00:00`);
  const count = options.range === '3d' ? 3 : options.range === 'rest_of_week'
    ? 8 - (start.getDay() || 7) : options.range === 'weekdays' ? 7 : 7;
  const eligibleDates = Array.from({ length: Math.max(0, count) }, (_, index) => addLocalDays(today, index))
    .filter((date) => options.range !== 'weekdays' || (options.weekdays?.length
      ? options.weekdays.includes(new Date(`${date}T12:00:00`).getDay() || 7)
      : ![0, 6].includes(new Date(`${date}T12:00:00`).getDay())));
  const requested = Math.max(1, Math.min(7, options.timesPerWeek ?? eligibleDates.length));
  const ratio = pressureRatio[rules.pressure];
  const candidates = eligibleDates.map((date) => {
    const weekday = new Date(`${date}T12:00:00`).getDay() || 7;
    const dayGaps = gapsByDate.filter((gap) => gap.date === date);
    const occupied = existingBlocks.filter((block) => block.date === date && block.status !== 'bumped');
    const slots = dayGaps.flatMap((gap) => {
      const busy = occupied.filter((block) => overlaps(block.startMin, block.endMin, gap.startMin, gap.endMin))
        .sort((a, b) => a.startMin - b.startMin);
      const free: Array<[number, number]> = [];
      let cursor = gapStart(gap);
      for (const block of busy) {
        if (block.startMin > cursor) free.push([cursor, Math.min(block.startMin, gapEnd(gap))]);
        cursor = Math.max(cursor, block.endMin);
      }
      if (cursor < gapEnd(gap)) free.push([cursor, gapEnd(gap)]);
      return free.map(([freeStart, freeEnd]) => {
        const prefStart = options.timePref === 'morning' ? 5 * 60 : options.timePref === 'afternoon' ? 12 * 60 : options.timePref === 'evening' ? 17 * 60 : 0;
        const prefEnd = options.timePref === 'morning' ? 12 * 60 : options.timePref === 'afternoon' ? 17 * 60 : options.timePref === 'evening' ? 22 * 60 : 1440;
        const startMin = Math.max(freeStart, gapStart(gap), prefStart);
        const endMin = Math.min(freeEnd, gapEnd(gap), prefEnd);
        const usableMin = Math.min(event.durationMin, Math.floor((endMin - startMin) * ratio));
        const protectedTime = quietOverlap(startMin, startMin + usableMin, minuteOfDay(rules.quietStart), minuteOfDay(rules.quietEnd))
          || overlaps(startMin, startMin + usableMin, minuteOfDay(rules.lunchStart), minuteOfDay(rules.lunchEnd));
        const nearBoundPlace = Boolean(event.nodeId && dayGaps.some((item) => item.nodeId === event.nodeId));
        return { gapId: gap.id, startMin, endMin: startMin + usableMin, freeMin: endMin - startMin,
          nearby: nearBoundPlace, protectedTime, enough: usableMin >= Math.min(15, event.durationMin) };
      }).filter((slot) => slot.enough && !slot.protectedTime)
        .map((slot) => ({ gapId: gap.id, startMin: slot.startMin, endMin: slot.endMin, freeMin: slot.freeMin, nearby: slot.nearby }));
    }).sort((a, b) => Number(b.nearby) - Number(a.nearby) || b.freeMin - a.freeMin || a.startMin - b.startMin);
    return { date, weekday, slots };
  });
  const selectedDates = new Set(candidates.slice().sort((a, b) =>
    (b.slots[0]?.freeMin ?? 0) - (a.slots[0]?.freeMin ?? 0)).slice(0, requested).map(({ date }) => date));
  let anchoredStart: number | null = null;
  const consecutiveCap = Math.max(1, rules.maxConsecutiveBlocks);
  return candidates.map(({ date, weekday, slots }) => {
    const completed = event.lastCompletedDate === date || existingBlocks.some((block) => block.date === date && block.eventId === event.id && block.status === 'done');
    const protectedBlock = existingBlocks.some((block) => block.date === date && block.eventId === event.id && block.source === 'manual');
    const auditIssues = completed ? ['已完成实例保留'] : protectedBlock ? ['保留手动安排'] : [];
    if (completed || protectedBlock) return { date, weekdayLabel: '周' + '一二三四五六日'[weekday - 1], selectedSlot: null, alternatives: [], auditIssues };
    const isSelected = selectedDates.has(date);
    const anchored = options.anchorSameTime && anchoredStart !== null ? slots.find((slot) => slot.startMin === anchoredStart) : undefined;
    const chosen = isSelected ? anchored ?? slots[0] : undefined;
    if (chosen && chosen.endMin - chosen.startMin > 0 && consecutiveCap >= 1) anchoredStart ??= chosen.startMin;
    const skippedReason = chosen ? undefined : !isSelected ? '未选入本周频次' : slots.length ? '未找到满足固定时段的备选窗' : '无满足作息与占用约束的空窗';
    if (skippedReason) auditIssues.push(skippedReason);
    return { date, weekdayLabel: '周' + '一二三四五六日'[weekday - 1],
      selectedSlot: chosen ? { gapId: chosen.gapId, startMin: chosen.startMin, endMin: chosen.endMin } : null,
      alternatives: slots.filter((slot) => slot !== chosen).slice(0, 3).map(({ gapId, startMin, endMin }) => ({ gapId, startMin, endMin })),
      ...(skippedReason ? { skippedReason } : {}), auditIssues };
  });
}
function minuteOfDay(value: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : -1;
}
function overlaps(start: number, end: number, otherStart: number, otherEnd: number): boolean {
  return start < otherEnd && otherStart < end;
}

export function formatLocalDate(date: Date): string {
  return [String(date.getFullYear()).padStart(4, '0'), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-');
}

export function isLocalDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && formatLocalDate(new Date(value + 'T12:00:00')) === value;
}

export function addLocalDays(isoDate: string, days: number): string {
  const date = new Date(isoDate + 'T12:00:00');
  date.setDate(date.getDate() + days);
  return formatLocalDate(date);
}

export function localTimeAnchor(now = new Date()) {
  const weekday = now.getDay() || 7;
  return { todayIso: formatLocalDate(now), weekday, weekdayLabel: '周' + '一二三四五六日'[weekday - 1],
    nowClock: String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0'),
    nowMin: now.getHours() * 60 + now.getMinutes(), timezoneOffsetMin: -now.getTimezoneOffset() };
}

function localMinuteTimestamp(date: string, minute: number): number {
  const time = new Date(date + 'T00:00:00');
  time.setHours(0, minute, 0, 0);
  return time.getTime();
}

function gapStart(gap: PlannerGap): number {
  return Math.max(gap.startMin, gap.usableStartMin ?? gap.startMin);
}

function gapEnd(gap: PlannerGap): number {
  return Math.min(gap.endMin, gap.usableEndMin ?? gap.endMin);
}

function blockMinutesWithinGap(block: ScheduledBlock, gap: PlannerGap): number {
  return Math.max(0, Math.min(block.endMin, gapEnd(gap)) - Math.max(block.startMin, gapStart(gap)));
}

function quietOverlap(start: number, end: number, quietStart: number, quietEnd: number): boolean {
  if (quietStart < 0 || quietEnd < 0) return false;
  return quietStart <= quietEnd ? overlaps(start, end, quietStart, quietEnd)
    : overlaps(start, end, quietStart, 1440) || overlaps(start, end, 0, quietEnd);
}
const categoryRank: Record<EventCategory, number> = { fixed: 0, ddl: 1, errand: 2, cycle: 3, habit: 4 };
const priorityRank: Record<EventPriority, number> = { HIGH: 0, MID: 1, LOW: 2 };
const pressureRatio = { relaxed: 0.5, balanced: 0.65, sprint: 0.85 } as const;

export function applyPlannerL3Preferences(rules: RestRules, memories: readonly L3AtomicMemory[] = []): RestRules {
  const result = { ...rules };
  for (const memory of memories) {
    if (memory.scope !== 'PLANNER') continue;
    if (/松弛档|(?:<=|≤)\s*50\s*%|pressure\s*[:=]\s*relaxed/i.test(memory.text)) result.pressure = 'relaxed';
    const consecutive = /(?:连续专注(?:块)?上限|maxConsecutiveBlocks)\s*[:：=]?\s*(?:<=|≤)?\s*(\d+)/i.exec(memory.text);
    const chunk = /(?:长任务拆分上限|单块最长|maxChunkMin)\s*[:：=]?\s*(?:<=|≤)?\s*(\d+)/i.exec(memory.text);
    if (consecutive && Number(consecutive[1]) >= 1) result.maxConsecutiveBlocks = Math.min(result.maxConsecutiveBlocks, Number(consecutive[1]));
    if (chunk && Number(chunk[1]) >= 15) result.maxChunkMin = Math.min(result.maxChunkMin ?? 60, Number(chunk[1]));
  }
  return result;
}

export function isRecurringEventCompletedOn(event: UnifiedEvent, date: string): boolean {
  return (event.category === 'cycle' || event.category === 'habit') && event.lastCompletedDate === date;
}

export function autoScheduleEventsAntiBurnout(
  events: readonly UnifiedEvent[], gaps: readonly PlannerGap[], existingBlocks: readonly ScheduledBlock[],
  rules: RestRules, l3PlannerMemories?: readonly L3AtomicMemory[],
): ScheduleResult {
  const restRules = applyPlannerL3Preferences(rules, l3PlannerMemories);
  const placedBlocks: ScheduledBlock[] = [];
  const deferredEventIds: string[] = [];
  const sorted = [...events].filter((event) => !event.completed).sort((a, b) => categoryRank[a.category] - categoryRank[b.category]
    || priorityRank[a.priority] - priorityRank[b.priority]
    || (a.deadlineIso ?? '9999').localeCompare(b.deadlineIso ?? '9999'));
  const gapState = new Map<string, { workUsed: number; consecutive: number; cursor: number; cap: number }>();
  const totalGapMin = gaps.reduce((sum, gap) => sum + Math.max(0, gapEnd(gap) - gapStart(gap)), 0);
  const activeExistingBlocks = existingBlocks.filter((block) => block.status !== 'bumped');
  const existingMin = activeExistingBlocks
    .reduce((sum, block) => sum + gaps
      .filter((gap) => gap.date === block.date && gap.id === block.gapId)
      .reduce((duration, gap) => duration + blockMinutesWithinGap(block, gap), 0), 0);
  const matching = [...gaps].sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
  for (const event of sorted) {
    const eligibleGaps = event.lastCompletedDate ? matching.filter((gap) => !isRecurringEventCompletedOn(event, gap.date)) : matching;
    if (matching.length && !eligibleGaps.length) continue;
    const deadline = event.category === 'ddl' && event.deadlineIso != null ? new Date(event.deadlineIso) : null;
    if (deadline && !Number.isFinite(deadline.getTime())) { deferredEventIds.push(event.id); continue; }
    const deadlineDay = deadline ? formatLocalDate(deadline) : null;
    const alreadyScheduledMin = activeExistingBlocks
      .filter((block) => block.eventId === event.id && !isRecurringEventCompletedOn(event, block.date))
      .reduce((sum, block) => sum + Math.max(0, block.endMin - block.startMin), 0);
    let remaining = Math.max(0, event.durationMin - alreadyScheduledMin);
    if (remaining <= 0) continue;
    let partIndex = 0;
    for (const gap of eligibleGaps) {
      if (remaining <= 0) break;
      const fixedStart = event.category === 'fixed' ? event.fixedStartMin : null;
      const fixedEnd = event.category === 'fixed' ? event.fixedEndMin : null;
      const fixedDate = event.deadlineIso ? formatLocalDate(new Date(event.deadlineIso)) : null;
      const startMin = gapStart(gap);
      const endMin = gapEnd(gap);
      if (endMin <= startMin) continue;
      if (fixedStart != null && (fixedStart < startMin || (fixedEnd ?? fixedStart + event.durationMin) > endMin
        || (fixedDate && fixedDate !== gap.date))) continue;
      const stateKey = `${gap.date}|${gap.id}|${startMin}|${endMin}`;
      let state = gapState.get(stateKey);
      if (!state) {
        const cap = Math.floor((endMin - startMin) * pressureRatio[restRules.pressure]);
        const existing = activeExistingBlocks.filter((block) => block.date === gap.date);
        const existingWork = existing.reduce((sum, block) => sum + blockMinutesWithinGap(block, gap), 0);
        state = { workUsed: existingWork, consecutive: 0, cursor: startMin, cap };
        gapState.set(stateKey, state);
      }
      if (fixedStart != null) state.cursor = Math.max(state.cursor, fixedStart);
      if (deadlineDay && gap.date > deadlineDay) break;
      const usableEnd = deadline && gap.date === deadlineDay
        ? Math.min(endMin, deadline.getHours() * 60 + deadline.getMinutes()) : endMin;
      while (remaining > 0 && state.cursor < usableEnd && state.workUsed < state.cap) {
        const cursor = state.cursor;
        if (fixedStart != null && cursor !== fixedStart) break;
        const occupied = [...activeExistingBlocks, ...placedBlocks].find((block) => block.date === gap.date
          && overlaps(cursor, cursor + 1, block.startMin, block.endMin));
        if (occupied) { state.cursor = occupied.endMin; state.consecutive += 1; continue; }
        if (state.consecutive >= Math.max(1, restRules.maxConsecutiveBlocks)) {
          state.cursor += 15;
          state.consecutive = 0;
          continue;
        }
        const blockedEnd = protectedIntervalEnd(cursor, restRules);
        if (blockedEnd > cursor) { state.cursor = blockedEnd; continue; }
        const nextOccupied = [...activeExistingBlocks, ...placedBlocks]
          .filter((block) => block.date === gap.date && block.startMin > cursor)
          .reduce((next, block) => Math.min(next, block.startMin), usableEnd);
        const nextProtected = nextProtectedStart(cursor, restRules, usableEnd);
        const budgetLeft = state.cap - state.workUsed;
        const duration = Math.min(remaining, fixedStart != null ? remaining : (restRules.maxChunkMin ?? 60),
          nextOccupied - cursor, nextProtected - cursor, budgetLeft);
        if (fixedStart != null && duration !== remaining) break;
        if (duration < Math.min(15, remaining) && budgetLeft >= Math.min(15, remaining)) {
          state.cursor = Math.min(nextOccupied, nextProtected, usableEnd);
          continue;
        }
        placedBlocks.push(makeBlock(event.id, gap, cursor, duration, ++partIndex));
        remaining -= duration;
        state.workUsed += duration;
        state.cursor = cursor + duration;
        state.consecutive += 1;
        if (fixedStart != null) break;
      }
    }
    const parts = placedBlocks.filter((block) => block.eventId === event.id);
    for (const part of parts) part.partTotal = parts.length;
    if (remaining > 0) deferredEventIds.push(event.id);
  }
  const plannedMin = placedBlocks.reduce((sum, block) => sum + block.endMin - block.startMin, 0);
  const allPlannedMin = existingMin + plannedMin;
  const freeRestMin = Math.max(0, totalGapMin - allPlannedMin);
  return { placedBlocks, deferredEventIds, summary: { plannedMin, freeRestMin,
    fillRatio: totalGapMin === 0 ? 0 : allPlannedMin / totalGapMin } };
}

function protectedIntervalEnd(minute: number, rules: RestRules): number {
  const lunchStart = minuteOfDay(rules.lunchStart);
  const lunchEnd = minuteOfDay(rules.lunchEnd);
  if (lunchStart >= 0 && lunchEnd > lunchStart && minute >= lunchStart && minute < lunchEnd) return lunchEnd;
  const quietStart = minuteOfDay(rules.quietStart);
  const quietEnd = minuteOfDay(rules.quietEnd);
  if (quietStart < 0 || quietEnd < 0) return minute;
  if (quietStart <= quietEnd) return minute >= quietStart && minute < quietEnd ? quietEnd : minute;
  if (minute >= quietStart) return 1440;
  if (minute < quietEnd) return quietEnd;
  return minute;
}

function nextProtectedStart(minute: number, rules: RestRules, fallback: number): number {
  const starts = [minuteOfDay(rules.lunchStart), minuteOfDay(rules.quietStart)]
    .filter((start) => start > minute);
  return starts.length ? Math.min(fallback, ...starts) : fallback;
}

function makeBlock(eventId: string, gap: PlannerGap, startMin: number, duration: number, partIndex: number): ScheduledBlock {
  return { id: `${eventId}-${gap.date}-${startMin}-${partIndex}`, eventId, date: gap.date, gapId: gap.id,
    startMin, endMin: startMin + duration, partIndex, partTotal: 1, status: 'placed', source: 'auto', updatedAt: new Date().toISOString() };
}

export function isValidDeadline(value: unknown): value is string {
  return typeof value === 'string' && isLocalDate(value.slice(0, 10))
    && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.test(value)
    && Number.isFinite(Date.parse(value));
}

export function auditScheduleAndNegotiation(input: AuditorInput): { issues: string[]; ddlLocked: boolean } {
  const issues = audit(input.snapshot, input.routePlan);
  const deadlines = new Map(input.hardDeadlineEvents.map((event) => [event.id, event]));
  const occupied = [...(input.existingBlocks ?? [])];
  let ddlLocked = false;
  for (const change of input.proposedChanges ?? []) {
    const hardDeadline = deadlines.get(change.eventId);
    const { toDate, toStartMin: start, toEndMin } = change;
    const end = toEndMin ?? (hardDeadline ? start + hardDeadline.durationMin : null);
    if (hardDeadline?.deadlineIso != null) {
      if (!isValidDeadline(hardDeadline.deadlineIso)) {
        ddlLocked = true;
        issues.push('DDL LOCK：' + hardDeadline.title + ' 的截止时间无效。');
      } else if (end !== null && localMinuteTimestamp(toDate, end) > Date.parse(hardDeadline.deadlineIso)) {
        ddlLocked = true;
        issues.push('DDL LOCK：' + hardDeadline.title + ' 将超过硬截止时间。');
      }
    }
    if (end === null) continue;
    const label = toDate + ' ' + start + '–' + end + ' 分钟';
    if (!isLocalDate(toDate) || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 1440 || start >= end) {
      issues.push(label + ' 的积木时段无效。');
      continue;
    }
    const rules = input.restRules;
    if (rules && (overlaps(start, end, minuteOfDay(rules.lunchStart), minuteOfDay(rules.lunchEnd))
      || quietOverlap(start, end, minuteOfDay(rules.quietStart), minuteOfDay(rules.quietEnd)))) {
      issues.push(label + ' 侵占午休或夜间静默。');
    }
    if (occupied.some((block) => block.date === toDate && overlaps(start, end, block.startMin, block.endMin))) {
      issues.push(label + ' 与其他积木重叠。');
    }
    occupied.push({ date: toDate, startMin: start, endMin: end });
  }
  return { issues, ddlLocked };
}

export function auditPlannerBlocks(
  events: readonly UnifiedEvent[], blocks: readonly ScheduledBlock[], restRules: RestRules,
  existing: readonly ScheduledBlock[] = [],
) {
  return auditScheduleAndNegotiation({
    snapshot: { start: 'calendar', goal: 'calendar', now: 0, deadline: 1440, edges: [], tasks: [] },
    routePlan: { status: 'ok', reason: '', stops: [], arrival: 0, skipped: [], advice: [] },
    hardDeadlineEvents: events.filter((event) => event.category === 'ddl' && !event.completed),
    restRules,
    existingBlocks: existing.filter((block) => block.status !== 'bumped'),
    proposedChanges: blocks.filter((block) => block.status !== 'bumped').map((block) => ({
      eventId: block.eventId, fromStartMin: block.startMin, toStartMin: block.startMin, toEndMin: block.endMin, toDate: block.date,
    })),
  });
}

export type NegotiationIntent = {
  action: 'defer' | 'trim_window' | 'reduce_load' | 'split' | 'keep' | 'create_and_schedule' | 'reorder_priority';
  targetEventIds?: string[];
  targetDate?: string | null;
  excludeFromMin?: number | null;
  excludeToMin?: number | null;
  loadRatio?: number | null;
  replyHint?: string | null;
  newEvents?: UnifiedEvent[];
  orderConstraints?: Array<{ eventId: string; orderRank: number; dependsOnPrevious?: boolean }>;
  cycleOptions?: CycleWindowOptions | null;
};

export function validateNegotiationIntent(value: unknown, input: NegotiationInput): NegotiationIntent {
  const invalid = () => new Error('模型返回的协商意图不符合约定。');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const candidate = value as NegotiationIntent;
  if (!['defer', 'trim_window', 'reduce_load', 'split', 'keep', 'create_and_schedule', 'reorder_priority'].includes(candidate.action)) throw invalid();
  const { targetEventIds, targetDate, excludeFromMin, excludeToMin, loadRatio, replyHint } = candidate;
  if (targetEventIds !== undefined && targetEventIds !== null && (!Array.isArray(targetEventIds)
    || !targetEventIds.every((id) => typeof id === 'string' && input.events.some((event) => event.id === id && !event.completed)))) throw invalid();
  const today = formatLocalDate(input.nowDate ?? new Date());
  if (targetDate != null && (!isLocalDate(targetDate) || targetDate < today || targetDate > addLocalDays(today, 2))) throw invalid();
  if (candidate.action === 'defer' && (!targetDate || !targetEventIds?.length)) throw invalid();
  for (const bound of [excludeFromMin, excludeToMin]) {
    if (bound != null && (!Number.isInteger(bound) || bound < 0 || bound > 1440)) throw invalid();
  }
  if (candidate.action === 'trim_window' && (excludeFromMin == null || excludeToMin == null || excludeFromMin >= excludeToMin)) throw invalid();
  if (loadRatio != null && (!Number.isFinite(loadRatio) || loadRatio < 0 || loadRatio > 1)) throw invalid();
  if (replyHint != null && (typeof replyHint !== 'string' || replyHint.length > 200)) throw invalid();
  if (candidate.action === 'create_and_schedule' && (!Array.isArray(candidate.newEvents) || candidate.newEvents.length < 1
    || candidate.newEvents.length > 10 || candidate.newEvents.some((event) => !event || typeof event.id !== 'string'
      || !event.title || !['cycle','ddl','fixed','habit','errand'].includes(event.category)
      || !Number.isFinite(event.durationMin) || event.durationMin < 5 || event.durationMin > 480))) throw invalid();
  if (candidate.action === 'reorder_priority' && (!Array.isArray(candidate.orderConstraints) || !candidate.orderConstraints.length
    || candidate.orderConstraints.some((item) => !input.events.some((event) => event.id === item.eventId)
      || !Number.isInteger(item.orderRank) || item.orderRank < 1))) throw invalid();
  return { action: candidate.action, targetEventIds: targetEventIds ?? undefined, targetDate, excludeFromMin, excludeToMin,
    loadRatio, replyHint, newEvents: candidate.newEvents, orderConstraints: candidate.orderConstraints, cycleOptions: candidate.cycleOptions };
}

function localNegotiationIntent(text: string, input: NegotiationInput, today: string): NegotiationIntent {
  if (input.campus && (/新建|新增|创建|添加|安排/.test(text) && /分钟|分|每周|这周|本周/.test(text)
    || input.events.some((event) => text.includes(event.title) && /优先|顺序|先.*再/.test(text)))) {
    const command = parseNaturalPlanCommand(text, input.campus, input.events, input.nowDate ?? new Date(), input.l3SupervisorMemories ?? []);
    if (command.action === 'create_and_schedule') return { action: command.action, newEvents: command.events, orderConstraints: command.orderConstraints, cycleOptions: command.cycleOptions };
    if (command.action === 'reorder_priority') return { action: command.action, orderConstraints: command.orderConstraints };
  }
  const active = input.events.filter((event) => !event.completed);
  const matches = (phrase: string) => active.filter((event) =>
    [event.title, event.id].some((label) => label && phrase.toLowerCase().includes(label.toLowerCase())));
  let targets = matches(text);
  if (!targets.length && /(?:这|那)(?:项|个|件)|照刚才/.test(text)) {
    const lastUser = input.l1History.slice().reverse().find((turn) => turn.role === 'user');
    if (lastUser) targets = matches(lastUser.text);
  }
  if (!targets.length && /论文|交作业|截止|DDL/i.test(text)) {
    const ddl = active.filter((event) => event.category === 'ddl');
    if (ddl.length === 1) targets = ddl;
  }
  const targetEventIds = targets.length ? targets.map((event) => event.id) : undefined;
  const afternoon = /下午.*(?:不想动|不安排|休息|留空)/.test(text);
  const evening = /晚上.*(?:留空|摸鱼|休息|不想动|不安排)|留.*晚上/.test(text);
  if (afternoon || evening) return { action: 'trim_window', targetEventIds, excludeFromMin: afternoon ? 720 : 1080,
    excludeToMin: evening ? 1440 : 1080 };
  if (/少排|少安排|减负|减少|太累|太满/.test(text)) return { action: 'reduce_load', targetEventIds, loadRatio: /一半/.test(text) ? 0.5 : 0.75 };
  if (/拆分|拆开|拆成/.test(text)) return { action: 'split', targetEventIds };
  if (/挪|推迟|延期|延后|明天|后天/.test(text) && targetEventIds) {
    return { action: 'defer', targetEventIds, targetDate: addLocalDays(today, /后天/.test(text) ? 2 : 1) };
  }
  return { action: 'keep' };
}

export function negotiateLazyTurn(userText: string, input: NegotiationInput, intent?: NegotiationIntent): NegotiationResult {
  const startedAt = Date.now();
  const now = input.nowDate ?? new Date();
  const today = formatLocalDate(now);
  const action = intent ? validateNegotiationIntent(intent, { ...input, nowDate: now }) : localNegotiationIntent(userText, input, today);
  const targetIds = action.targetEventIds ? new Set(action.targetEventIds) : null;
  const active = input.events.filter((event) => !event.completed);
  const flexible = new Set(active.filter((event) => event.category !== 'ddl' && event.category !== 'fixed'
    && (!targetIds || targetIds.has(event.id))).map((event) => event.id));
  const editable = (block: ScheduledBlock) => block.date === (action.action === 'defer' ? today : action.targetDate ?? today)
    && block.status === 'placed' && flexible.has(block.eventId);
  const original = new Set(input.blocks);
  let blocks = [...input.blocks];
  let events = [...input.events];
  const diffs: PlannerDiff[] = [];
  let reply = '可以指定要调整的任务、日期或时段。';
  let ddlLocked = false;
  let auditLatencyMs = 0;

  if (action.action === 'create_and_schedule') {
    const created = (action.newEvents ?? []).map((event, index) => ({ ...event, orderRank: event.orderRank ?? index + 1 }));
    events = [...events, ...created];
    for (const event of created) {
      if (event.recurrence && input.campus) {
        const slots = planMultiDayCycleWindows(event, { ...event.recurrence, startDate: today }, input.gaps,
          blocks, input.restRules, input.campus, input.l3SupervisorMemories);
        for (const slot of slots) if (slot.selectedSlot) blocks.push({
          id: `${event.id}-${slot.date}`, eventId: event.id, date: slot.date, gapId: slot.selectedSlot.gapId,
          startMin: slot.selectedSlot.startMin, endMin: slot.selectedSlot.endMin, partIndex: 1, partTotal: 1,
          status: 'placed', source: 'auto', updatedAt: now.toISOString(),
        });
      } else {
        const planned = autoScheduleEventsAntiBurnout([event], input.gaps, blocks, input.restRules, input.l3SupervisorMemories);
        blocks.push(...planned.placedBlocks);
      }
    }
    diffs.push(...created.map((event) => ({ kind: 'add' as const, eventId: event.id, detail: `已创建并排序：${event.title}` })));
    reply = `已创建 ${created.length} 项任务并生成时隙预览。`;
  } else if (action.action === 'reorder_priority') {
    const rank = new Map((action.orderConstraints ?? []).map((item) => [item.eventId, item.orderRank]));
    events = events.map((event) => rank.has(event.id) ? { ...event, orderRank: rank.get(event.id) } : event)
      .sort((left, right) => (left.orderRank ?? Number.MAX_SAFE_INTEGER) - (right.orderRank ?? Number.MAX_SAFE_INTEGER));
    diffs.push(...(action.orderConstraints ?? []).map((item) => ({ kind: 'keep' as const, eventId: item.eventId, detail: `优先序位 ${item.orderRank}` })));
    reply = '已按口语顺序重排事件优先级。';
  } else if (action.action === 'defer' && action.targetDate) {
    const date = action.targetDate;
    const targetGaps = input.gaps.filter((gap) => gap.date === date);
    for (const event of active.filter((item) => targetIds?.has(item.id) && item.category !== 'fixed')) {
      const moving = blocks.filter((block) => block.eventId === event.id && block.status === 'placed' && block.date >= today && block.date !== date);
      const retained = blocks.filter((block) => !moving.includes(block));
      const planned = autoScheduleEventsAntiBurnout([event], targetGaps, retained, input.restRules);
      if (event.category === 'ddl' && planned.deferredEventIds.length) {
        const relaxed = autoScheduleEventsAntiBurnout([{ ...event, category: 'cycle' }], targetGaps, retained, input.restRules);
        const proposed = relaxed.placedBlocks;
        const deadline = event.deadlineIso ? new Date(event.deadlineIso) : null;
        const checkedAt = Date.now();
        const attempted = auditPlannerBlocks([event], proposed, input.restRules);
        auditLatencyMs += Date.now() - checkedAt;
        ddlLocked ||= attempted.ddlLocked || (deadline !== null && isValidDeadline(event.deadlineIso) && date > formatLocalDate(deadline));
        continue;
      }
      if (!planned.placedBlocks.length || planned.deferredEventIds.length) continue;
      blocks = [...retained, ...planned.placedBlocks];
      diffs.push({ kind: 'defer', eventId: event.id, date, detail: '已移到 ' + date + ' 的可用空窗。' });
    }
    reply = diffs.length ? '已为指定任务安排目标日的空窗。' : '目标日没有足够的可用空窗，保留现有日程。';
    if (ddlLocked) {
      blocks = [...input.blocks];
      diffs.length = 0;
      const compromise = active.filter((item) => item.category !== 'ddl' && item.category !== 'fixed' && item.durationMin >= 60)
        .sort((a, b) => b.durationMin - a.durationMin)
        .find((item) => blocks.some((block) => block.eventId === item.id && block.date === today && block.status === 'placed'));
      if (compromise) {
        const durationMin = Math.floor(compromise.durationMin / 2);
        let remaining = durationMin;
        blocks = blocks.flatMap((block) => {
          if (block.eventId !== compromise.id || block.date !== today || block.status !== 'placed') return [block];
          const kept = Math.min(remaining, block.endMin - block.startMin);
          remaining -= kept;
          return kept ? [{ ...block, endMin: block.startMin + kept }] : [];
        });
        events = events.map((item) => item.id === compromise.id ? { ...item, durationMin } : item);
        diffs.push({ kind: 'resize', eventId: compromise.id, date: today, detail: '折中方案：缩短' + compromise.title + '。' });
      }
      reply = '[DDL LOCK · 拒绝推迟] 目标安排会超过硬截止时间。' + (diffs.length ? '可单独采纳下方减负方案。' : '');
    }
  } else if (action.action !== 'keep') {
    const day = action.targetDate ?? today;
    const affected = blocks.filter(editable).sort((a, b) => a.startMin - b.startMin);
    const ratio = action.loadRatio ?? 0.5;
    const from = action.excludeFromMin ?? 0;
    const to = action.excludeToMin ?? 1440;
    let remaining = Math.round(affected.reduce((sum, block) => sum + block.endMin - block.startMin, 0) * ratio);
    const replacements = new Map<ScheduledBlock, ScheduledBlock[]>();
    for (const block of affected) {
      let kept: ScheduledBlock[];
      if (action.action === 'trim_window') {
        if (!overlaps(block.startMin, block.endMin, from, to)) continue;
        kept = [
          ...(block.startMin < from ? [{ ...block, endMin: from }] : []),
          ...(block.endMin > to ? [{ ...block, id: block.startMin < from ? block.id + '-after' : block.id, startMin: to }] : []),
        ];
      } else if (action.action === 'reduce_load') {
        const minutes = Math.min(remaining, block.endMin - block.startMin);
        remaining -= minutes;
        if (minutes === block.endMin - block.startMin) continue;
        kept = minutes ? [{ ...block, endMin: block.startMin + minutes }] : [];
      } else {
        kept = splitScheduledBlock(block, 30);
        if (kept.length === 1) continue;
      }
      replacements.set(block, kept);
      diffs.push({ kind: kept.length > 1 ? 'split' : kept.length ? 'resize' : 'defer', eventId: block.eventId, date: day,
        startMin: block.startMin, endMin: block.endMin, detail: kept.length ? '已调整柔性积木。' : '已移出该柔性积木。' });
    }
    blocks = blocks.flatMap((block) => replacements.get(block) ?? [block]);
    // 对尚未排程的日期，也能生成符合减负或留白要求的起始计划。
    if (!input.blocks.some((block) => block.date === day && block.status === 'placed') && action.action !== 'split') {
      const gaps = input.gaps.filter((gap) => gap.date === day).flatMap((gap) => {
        if (action.action !== 'trim_window') return [gap];
        return ([[gapStart(gap), Math.min(gapEnd(gap), from)], [Math.max(gapStart(gap), to), gapEnd(gap)]])
          .filter(([start, end]) => end > start)
          .map(([start, end]) => ({ ...gap, id: gap.id, startMin: start, endMin: end, usableStartMin: start, usableEndMin: end }));
      });
      const planned = autoScheduleEventsAntiBurnout(active.filter((event) => flexible.has(event.id)), gaps, blocks,
        { ...input.restRules, pressure: 'relaxed' });
      let limit = action.action === 'reduce_load'
        ? Math.floor(gaps.reduce((sum, gap) => sum + gapEnd(gap) - gapStart(gap), 0) * ratio) : Infinity;
      for (const block of planned.placedBlocks) {
        const minutes = Math.min(block.endMin - block.startMin, limit);
        if (minutes <= 0) break;
        limit -= minutes;
        blocks.push({ ...block, endMin: block.startMin + minutes });
        diffs.push({ kind: 'add', eventId: block.eventId, date: day, detail: '已在可用时段安排柔性积木。' });
      }
    }
    reply = diffs.length ? '已调整指定时段的柔性安排，保留硬截止与固定预约。' : '指定时段没有可调整的柔性积木。';
  }

  const planningLatencyMs = Date.now() - startedAt - auditLatencyMs;
  const auditStartedAt = Date.now();
  const audited = auditPlannerBlocks(events, blocks.filter((block) => !original.has(block)), input.restRules,
    blocks.filter((block) => original.has(block)));
  auditLatencyMs += Date.now() - auditStartedAt;
  if (audited.issues.length) reply = 'Tier 3 审计已拦截：' + audited.issues[0];
  ddlLocked ||= audited.ddlLocked;
  const diffSummary = diffs.length ? '已生成 ' + diffs.length + ' 项调整。' : '日程无变更。';
  const createdAt = now.toISOString();
  const userTurn: L1NegotiationTurn = { role: 'user', text: userText, createdAt };
  const assistantTurn: L1NegotiationTurn = { role: 'assistant', text: reply, diffSummary, ddlLocked, createdAt };
  return { reply, events, blocks, history: [...input.l1History, userTurn, assistantTurn].slice(-12), ddlLocked,
    diffSummary, diffs, auditErrors: audited.issues, auditLatencyMs, planningLatencyMs };
}

function splitScheduledBlock(block: ScheduledBlock, maxChunk: number): ScheduledBlock[] {
  const chunks: ScheduledBlock[] = [];
  let startMin = block.startMin;
  while (startMin < block.endMin) {
    const endMin = Math.min(block.endMin, startMin + maxChunk);
    chunks.push({ ...block, id: `${block.id}-split-${chunks.length + 1}`, startMin, endMin,
      partIndex: chunks.length + 1, partTotal: Math.ceil((block.endMin - block.startMin) / maxChunk) });
    startMin = endMin;
  }
  return chunks;
}

