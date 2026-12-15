import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateEventLocally, autoScheduleEventsAntiBurnout, auditScheduleAndNegotiation, negotiateLazyTurn, validateNegotiationIntent, parseNaturalPlanCommand, planMultiDayCycleWindows } from './planner-v2.ts';

const rules = {
  pressure: 'balanced', lunchStart: '12:00', lunchEnd: '13:00',
  quietStart: '22:00', quietEnd: '07:00', maxConsecutiveBlocks: 2,
};
const date = '2026-12-08';
function event(id, category = 'habit', durationMin = 90, priority = 'MID') {
  return { id, title: id, category, durationMin, priority, nodeId: null, placeName: '', deadlineText: null,
    deadlineIso: null, credential: { kind: 'plain', code: null, note: '' }, completed: false,
    createdAt: '2026-12-08T08:00:00.000Z', updatedAt: '2026-12-08T08:00:00.000Z' };
}
function gap(startMin, endMin, id = 'g') { return { id, date, startMin, endMin }; }

test('natural plan splits ordered errands and a weekly habit while redacting pickup codes', () => {
  const campus = { id: 'JLU', nodes: [{ id: 'depot', name: '菜鸟驿站', code: 'PK', aliases: ['驿站'] }] };
  const result = parseNaturalPlanCommand('先写实验报告60分钟再去菜鸟驿站取件码 ABC123，另外这周跑步3次每次45分', campus, [], new Date('2026-12-08T08:00:00'));
  assert.equal(result.action, 'create_and_schedule');
  assert.deepEqual(result.events.map(({ category, orderRank, dependsOnPrevious }) => [category, orderRank, dependsOnPrevious]), [
    ['ddl', 1, false], ['errand', 2, true], ['cycle', 3, true],
  ]);
  assert.deepEqual(result.events.map(({ title }) => title), ['写实验报告', '菜鸟驿站', '跑步']);
  assert.equal(result.events[1].nodeId, 'depot');
  assert.equal(result.events[2].recurrence.timesPerWeek, 3);
  assert.equal(result.events[2].durationMin, 45);
  assert.match(result.redactedText, /取件码\[已脱敏凭证\]/);
  assert.doesNotMatch(JSON.stringify(result), /ABC123/);
});

test('weekly cycle windows keep completed and manual blocks and choose the freest requested days', () => {
  const recurring = { ...event('run', 'cycle', 45), lastCompletedDate: date };
  const days = [date, '2026-12-09', '2026-12-10', '2026-12-11'].flatMap((day, index) => [
    { id: 'gap-' + day, date: day, startMin: 9 * 60, endMin: 12 * 60 },
  ]);
  const blocks = [
    { id: 'done', eventId: 'run', date, gapId: 'gap-' + date, startMin: 540, endMin: 585, partIndex: 1, partTotal: 1, status: 'done', source: 'auto' },
    { id: 'manual', eventId: 'run', date: '2026-12-09', gapId: 'gap-2026-12-09', startMin: 600, endMin: 645, partIndex: 1, partTotal: 1, status: 'placed', source: 'manual' },
    { id: 'other', eventId: 'exam', date: '2026-12-10', gapId: 'gap-2026-12-10', startMin: 540, endMin: 720, partIndex: 1, partTotal: 1, status: 'placed', source: 'auto' },
  ];
  const slots = planMultiDayCycleWindows(recurring, { range: '7d', timesPerWeek: 1, startDate: date }, days, blocks,
    { ...rules, lunchStart: '12:00', lunchEnd: '13:00' }, { id: 'JLU', nodes: [], edges: [] });
  assert.equal(slots[0].selectedSlot, null);
  assert.equal(slots[0].auditIssues[0], '已完成实例保留');
  assert.equal(slots[1].selectedSlot, null);
  assert.equal(slots[1].auditIssues[0], '保留手动安排');
  assert.equal(slots[2].selectedSlot, null);
  assert.equal(slots[3].selectedSlot.endMin - slots[3].selectedSlot.startMin, 45);
  assert.equal(blocks[0].status, 'done');
  assert.equal(blocks[1].source, 'manual');
});

test('negotiation treats null targetEventIds as an omitted optional field', () => {
  const intent = validateNegotiationIntent({ action: 'keep', targetEventIds: null }, { events: [], l1History: [], nowDate: new Date('2026-12-08T08:00:00') });
  assert.equal(intent.targetEventIds, undefined);
});

test('validates create and reorder negotiation intents', () => {
  const campus = { id: 'JLU', nodes: [] };
  const createdEvents = [event('new-a', 'habit', 30), event('new-b', 'habit', 20)];
  const createIntent = validateNegotiationIntent({
    action: 'create_and_schedule', newEvents: createdEvents,
    orderConstraints: [{ eventId: 'new-a', orderRank: 1 }, { eventId: 'new-b', orderRank: 2 }],
    cycleOptions: null,
  }, { events: [], l1History: [], nowDate: new Date('2026-12-08T08:00:00'), campus });
  assert.equal(createIntent.action, 'create_and_schedule');
  assert.equal(createIntent.newEvents.length, createdEvents.length);

  const existing = [event('a'), event('b')];
  const reordered = parseNaturalPlanCommand('先 b 再 a', campus, existing, new Date('2026-12-08T08:00:00'));
  assert.equal(reordered.action, 'reorder_priority');
  assert.deepEqual(reordered.orderConstraints.map((item) => item.eventId), ['b', 'a']);
  const localReorder = negotiateLazyTurn('先 b 再 a', {
    events: existing, blocks: [], gaps: [gap(480, 720)], restRules: rules, l1History: [], campus,
    nowDate: new Date('2026-12-08T08:00:00'),
  });
  assert.deepEqual(localReorder.events.map((item) => item.id), ['b', 'a']);
  const reorderIntent = validateNegotiationIntent({
    action: 'reorder_priority', orderConstraints: [
      { eventId: 'b', orderRank: 1, dependsOnPrevious: false },
      { eventId: 'a', orderRank: 2, dependsOnPrevious: true },
    ],
  }, { events: existing, l1History: [], nowDate: new Date('2026-12-08T08:00:00') });
  assert.equal(reorderIntent.action, 'reorder_priority');
  assert.deepEqual(reorderIntent.orderConstraints.map((item) => item.eventId), ['b', 'a']);
});

test('auto scheduling skips completed events on their completion date and allows the next occurrence', () => {
  const events = [
    { ...event('meal', 'cycle', 25), lastCompletedDate: date },
    { ...event('reading', 'habit', 25), lastCompletedDate: date },
    { ...event('appointment', 'fixed', 25), completed: true },
    { ...event('practice', 'habit', 25), lastCompletedDate: '2026-12-07' },
  ];
  const todayGap = gap(540, 720);
  const today = autoScheduleEventsAntiBurnout(events, [todayGap], [], rules);
  assert.deepEqual(today.placedBlocks.map(({ eventId }) => eventId), ['practice']);
  assert.deepEqual(today.deferredEventIds, []);

  const tomorrowDate = '2026-12-09';
  const twoDays = autoScheduleEventsAntiBurnout(events, [todayGap, { ...todayGap, date: tomorrowDate }], [], rules);
  assert.deepEqual(twoDays.placedBlocks.filter(({ date }) => date === tomorrowDate).map(({ eventId }) => eventId), ['meal', 'reading']);
});

 test('local estimate is deterministic and extracts event metadata', () => {
  const now = new Date('2026-12-08T08:00:00');
  const campus = { id: 'JLU', nodes: [{ id: 'library', name: '鼎新图书馆', code: 'LIB', aliases: ['图书馆'] }] };
  const first = estimateEventLocally('明天下午三点去图书馆取快递，半小时内', campus, now);
  const second = estimateEventLocally('明天下午三点去图书馆取快递，半小时内', campus, now);
  assert.deepEqual(first, second);
  assert.equal(first.category, 'errand');
  assert.equal(first.title, '去图书馆取快递');
  assert.equal(first.placeName, '图书馆');
  assert.equal(first.nodeId, 'library');
  assert.equal(first.durationMin, 30);
  assert.ok(Array.isArray(first.tags));
});

test('estimates a dated fixed event with a concrete start window', () => {
  const fixed = estimateEventLocally('明天下午三点有会议，需要60分钟', 'JLU', new Date('2026-12-08T08:00:00'));
  assert.equal(fixed.category, 'fixed');
  assert.equal(fixed.fixedStartMin, 15 * 60);
  assert.equal(fixed.fixedEndMin, 16 * 60);
  assert.equal(fixed.deadlineIso?.slice(0, 10), '2026-12-09');
});

test('pressure levels cap planned fill at 50, 65, and 85 percent', () => {
  for (const [pressure, expected] of [['relaxed', 0.5], ['balanced', 0.65], ['sprint', 0.85]]) {
    const result = autoScheduleEventsAntiBurnout([event('long', 'habit', 360)], [gap(8 * 60, 14 * 60)], [],
      { ...rules, pressure, lunchStart: '15:00', lunchEnd: '16:00' });
    assert.equal(result.summary.fillRatio, expected);
    assert.equal(result.summary.plannedMin, Math.floor(360 * expected));
    assert.equal(result.placedBlocks.reduce((sum, block) => sum + block.endMin - block.startMin, 0), result.summary.plannedMin);
  }
});

test('pressure cap accounts for existing work across tasks in the same gap', () => {
  const existing = [{ id: 'old', eventId: 'old-event', date, gapId: 'g', startMin: 8 * 60, endMin: 8 * 60 + 30,
    partIndex: 1, partTotal: 1, status: 'placed', updatedAt: 'x' }];
  const result = autoScheduleEventsAntiBurnout([event('a', 'fixed', 60), event('b', 'ddl', 60)], [gap(8 * 60, 10 * 60)], existing, rules);
  assert.equal(result.placedBlocks.reduce((sum, block) => sum + block.endMin - block.startMin, 0), 48);
  assert.equal(result.summary.fillRatio, 0.65);
});

test('bumped blocks remain visible but do not consume planner capacity or occupy time', () => {
  const bumped = [{ id: 'bumped', eventId: 'old', date, gapId: 'g', startMin: 8 * 60, endMin: 9 * 60,
    partIndex: 1, partTotal: 1, status: 'bumped', updatedAt: 'x' }];
  const result = autoScheduleEventsAntiBurnout([event('new', 'habit', 60)], [gap(8 * 60, 10 * 60)], bumped, rules);
  assert.equal(result.placedBlocks[0]?.startMin, 8 * 60);
  assert.equal(result.summary.plannedMin, 60);
  assert.equal(result.summary.fillRatio, 0.5);
});

test('uses commute-adjusted usable gap bounds for fill capacity and block placement', () => {
  const adjustedGap = { ...gap(8 * 60, 12 * 60), usableStartMin: 8 * 60 + 10, usableEndMin: 10 * 60 + 30 };
  const result = autoScheduleEventsAntiBurnout([event('task', 'habit', 180)], [adjustedGap], [], rules);
  assert.ok(result.placedBlocks.every((block) => block.startMin >= adjustedGap.usableStartMin && block.endMin <= adjustedGap.usableEndMin));
  assert.equal(result.summary.plannedMin, Math.floor((adjustedGap.usableEndMin - adjustedGap.usableStartMin) * 0.65));
});

test('scheduler protects lunch and quiet hours and chunks work with a rest break', () => {
  const result = autoScheduleEventsAntiBurnout([event('long', 'habit', 180)], [gap(11 * 60, 14 * 60)], [], rules);
  assert.ok(result.placedBlocks.every((block) => block.endMin - block.startMin <= 60));
  assert.ok(result.placedBlocks.every((block) => block.endMin <= 12 * 60 || block.startMin >= 13 * 60));
  assert.ok(result.placedBlocks.length >= 2);
  assert.ok(result.placedBlocks[1].startMin >= result.placedBlocks[0].endMin + 15);
  assert.ok(result.placedBlocks.every((block, index, all) => index === 0 || block.partIndex > 0 && block.partTotal === all.length));
  const quiet = autoScheduleEventsAntiBurnout([event('night', 'habit', 120)], [gap(21 * 60, 24 * 60)], [], rules);
  assert.ok(quiet.placedBlocks.every((block) => block.endMin <= 22 * 60));
});

test('priority order is fixed, ddl, errand, cycle, habit', () => {
  const events = [event('habit'), event('cycle', 'cycle'), event('errand', 'errand'), event('ddl', 'ddl'), event('fixed', 'fixed')];
  const result = autoScheduleEventsAntiBurnout(events, [gap(8 * 60, 18 * 60)], [], { ...rules, pressure: 'sprint' });
  const orderedIds = [...new Set(result.placedBlocks.map((block) => block.eventId))];
  assert.deepEqual(orderedIds, ['fixed', 'ddl', 'errand', 'cycle', 'habit']);
});

test('auditor locks hard-deadline changes after the deadline', () => {
  const audited = auditScheduleAndNegotiation({
    snapshot: { start: 'same', goal: 'same', now: 0, deadline: 1440, edges: [], tasks: [] },
    routePlan: { status: 'ok', reason: '', stops: [], arrival: 0, skipped: [], advice: [] },
    hardDeadlineEvents: [{ id: 'ddl', title: 'submit', deadlineIso: '2026-12-08T12:00:00', durationMin: 60 }],
    proposedChanges: [{ eventId: 'ddl', fromStartMin: 600, toStartMin: 600, toDate: '2026-12-09' }],
  });
  assert.equal(audited.ddlLocked, true);
  assert.ok(audited.issues.some((issue) => issue.includes('DDL LOCK')));
});

test('negotiation keeps up to six L1 conversation rounds, rejects postponement, and returns executable compromise diffs', () => {
  const history = Array.from({ length: 7 }, (_, index) => ({ role: 'user', text: `turn ${index}`, createdAt: 'x' }));
  const ddl = { ...event('ddl', 'ddl', 60, 'HIGH'), title: '论文', deadlineText: 'today 18:00', deadlineIso: '2026-12-08T18:00:00' };
  const flexible = event('study', 'habit', 120);
  const blocks = [
    { id: 'ddl-block', eventId: 'ddl', date, gapId: 'g', startMin: 17 * 60, endMin: 18 * 60, partIndex: 1, partTotal: 1, status: 'placed', updatedAt: 'x' },
    { id: 'study-block', eventId: 'study', date, gapId: 'g', startMin: 14 * 60, endMin: 16 * 60, partIndex: 1, partTotal: 1, status: 'placed', updatedAt: 'x' },
  ];
  const result = negotiateLazyTurn('把论文推迟到明天', { events: [ddl, flexible], blocks,
    gaps: [gap(8 * 60, 18 * 60)], restRules: rules, l1History: history, nowDate: new Date('2026-12-08T08:00:00') });
  assert.equal(result.history.length, 9);
  assert.equal(result.ddlLocked, true);
  assert.match(result.reply, /\[DDL LOCK · 拒绝推迟\]/);
  assert.equal(result.events.find((item) => item.id === 'study').durationMin, 60);
  assert.ok(result.blocks.some((block) => block.eventId === 'ddl'));
  assert.ok(result.diffs.some((diff) => diff.kind === 'resize' && diff.eventId === 'study'));
});

test('lazy multi-turn intent produces schedule diffs and trims the L1 window', () => {
  const priorTurns = [
    { role: 'user', text: '今天太满了，延后一些', createdAt: 'x' },
    { role: 'assistant', text: '我会保留截止事项', createdAt: 'x' },
  ];
  const result = negotiateLazyTurn('那就少安排一些', { events: [event('task', 'habit', 90)], blocks: [],
    gaps: [gap(8 * 60, 12 * 60)], restRules: rules, l1History: priorTurns, nowDate: new Date('2026-12-08T08:00:00') });
  assert.ok(result.diffs.length > 0);
  assert.ok(result.blocks.length > 0);
  assert.ok(result.history.length <= 12);
});

test('lazy afternoon and evening requests keep all work in the morning', () => {
  const result = negotiateLazyTurn('下午不想动，晚上给我留摸鱼时间', { events: [event('task', 'habit', 120)], blocks: [],
    gaps: [gap(8 * 60, 22 * 60)], restRules: rules, l1History: [], nowDate: new Date('2026-12-08T08:00:00') });
  assert.ok(result.blocks.length > 0);
  assert.ok(result.blocks.every((block) => block.endMin <= 12 * 60));
});

test('the half-load intent applies the relaxed fifty-percent cap', () => {
  const result = negotiateLazyTurn('今天少排一半', { events: [event('task', 'habit', 240)], blocks: [],
    gaps: [gap(8 * 60, 12 * 60)], restRules: rules, l1History: [], nowDate: new Date('2026-12-08T08:00:00') });
  const plannedMin = result.blocks.reduce((sum, block) => sum + block.endMin - block.startMin, 0);
  assert.equal(plannedMin, 120);
});

test('postpones a flexible event to tomorrow and emits executable block diffs', () => {
  const task = event('project', 'cycle', 60);
  const oldBlock = { id: 'today-block', eventId: 'project', date, gapId: 'today', startMin: 9 * 60, endMin: 10 * 60,
    partIndex: 1, partTotal: 1, status: 'placed', updatedAt: 'x' };
  const tomorrow = '2026-12-09';
  const result = negotiateLazyTurn('把 project 推迟到明天', { events: [task], blocks: [oldBlock],
    gaps: [gap(8 * 60, 12 * 60, 'today'), { ...gap(8 * 60, 12 * 60, 'tomorrow'), date: tomorrow }],
    restRules: rules, l1History: [], nowDate: new Date('2026-12-08T08:00:00') });
  assert.equal(result.blocks.some((block) => block.eventId === 'project' && block.date === date), false);
  assert.equal(result.blocks.some((block) => block.eventId === 'project' && block.date === tomorrow), true);
  assert.ok(result.diffs.some((diff) => diff.eventId === 'project' && diff.kind === 'defer'));
});

test('fixed events only place inside their fixed time window', () => {
  const fixed = { ...event('class', 'fixed', 60, 'HIGH'), fixedStartMin: 10 * 60, fixedEndMin: 11 * 60 };
  const accepted = autoScheduleEventsAntiBurnout([fixed], [gap(9 * 60, 12 * 60)], [], rules);
  assert.equal(accepted.placedBlocks[0].startMin, 10 * 60);
  const deferred = autoScheduleEventsAntiBurnout([fixed], [gap(8 * 60, 9 * 60)], [], rules);
  assert.equal(deferred.placedBlocks.length, 0);
  assert.deepEqual(deferred.deferredEventIds, ['class']);
});

test('DDL uses the actual split end, caps placement, and keeps a 15-minute remainder', () => {
  const ddl = { ...event('ddl', 'ddl', 75), deadlineIso: '2026-12-08T10:15:00' };
  const windows = [gap(480, 600), gap(600, 720, 'second'), { ...gap(480, 720), date: '2026-12-09' }];
  const result = autoScheduleEventsAntiBurnout([ddl], windows, [], rules);
  assert.equal(result.summary.plannedMin, 75);
  assert.deepEqual(result.deferredEventIds, []);
  const auditInput = {
    snapshot: { start: 'same', goal: 'same', now: 0, deadline: 1440, edges: [], tasks: [] },
    routePlan: { status: 'ok', reason: '', stops: [], arrival: 0, skipped: [], advice: [] },
    hardDeadlineEvents: [ddl], restRules: rules,
    proposedChanges: [{ eventId: ddl.id, fromStartMin: 600, toStartMin: 600, toEndMin: 615, toDate: date }],
  };
  assert.deepEqual(auditScheduleAndNegotiation(auditInput), { issues: [], ddlLocked: false });
  assert.equal(auditScheduleAndNegotiation({ ...auditInput, hardDeadlineEvents: [{ ...ddl, deadlineIso: 'invalid' }] }).ddlLocked, true);
  const rest = { eventId: 'other', fromStartMin: 0, toStartMin: 730, toEndMin: 760, toDate: date };
  assert.equal(auditScheduleAndNegotiation({ ...auditInput, proposedChanges: [
    rest, { ...rest, toStartMin: 750, toEndMin: 790 },
  ] }).issues.length, 3);
});

test('deterministic and structured negotiation change only the requested flexible work', () => {
  const lunch = event('吃饭', 'errand', 60);
  const study = event('复习', 'cycle', 60);
  const ddl = { ...event('论文', 'ddl', 60), deadlineIso: '2026-12-08T21:00:00' };
  const block = (id, startMin, endMin) => ({ id, eventId: id, date, gapId: 'g',
    startMin, endMin, partIndex: 1, partTotal: 1, status: 'placed', updatedAt: 'x' });
  const input = { events: [lunch, study, ddl], blocks: [block(lunch.id, 780, 840), block(study.id, 1140, 1200), block(ddl.id, 1200, 1260)],
    gaps: [gap(780, 1320), { ...gap(480, 720), date: '2026-12-09' }],
    l1History: [], restRules: rules, nowDate: new Date('2026-12-08T08:00:00') };
  const moved = negotiateLazyTurn('把吃饭挪到明天', input);
  assert.equal(moved.ddlLocked, false);
  assert.equal(moved.blocks.find((item) => item.eventId === lunch.id).date, '2026-12-09');
  assert.equal(negotiateLazyTurn('下午不想动', input).blocks.some((item) => item.id === lunch.id), false);
  const reduced = negotiateLazyTurn('今天好累少排一半', input);
  assert.equal(reduced.blocks.filter((item) => item.eventId !== ddl.id).reduce((sum, item) => sum + item.endMin - item.startMin, 0), 60);
  const structured = negotiateLazyTurn('按刚才说的调整', input, { action: 'trim_window', excludeFromMin: 1080, excludeToMin: 1440 });
  assert.deepEqual(structured.blocks.map((item) => item.id), [lunch.id, ddl.id]);
});

test('accepted planner preferences change the next schedule', () => {
  const windows = [gap(480, 720)];
  const events = [event('long', 'habit', 240)];
  const base = autoScheduleEventsAntiBurnout(events, windows, [], { ...rules, pressure: 'sprint' });
  const tuned = autoScheduleEventsAntiBurnout(events, windows, [], { ...rules, pressure: 'sprint' },
    [{ scope: 'PLANNER', topicKey: 'cap', text: '松弛档 ≤50%，连续专注上限 <= 2，长任务拆分上限 <= 45' }]);
  assert.ok(base.summary.plannedMin > tuned.summary.plannedMin);
  assert.equal(tuned.summary.fillRatio, 0.5);
  assert.ok(tuned.placedBlocks.every((item) => item.endMin - item.startMin <= 45));
});

test('local calendar keeps the local day before 08:00 in Asia/Shanghai', async () => {
  const saved = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  try {
    const { formatLocalDate, addLocalDays } = await import('./planner-v2.ts');
    const localEarly = new Date('2026-12-08T00:30:00+08:00');
    assert.equal(formatLocalDate(localEarly), '2026-12-08');
    assert.equal(addLocalDays('2026-12-31', 1), '2027-01-01');
    assert.equal(formatLocalDate(new Date(estimateEventLocally('今晚八点提交论文', 'JLU', localEarly).deadlineIso)), '2026-12-08');
    assert.equal(formatLocalDate(new Date(estimateEventLocally('下周一交作业', 'JLU', localEarly).deadlineIso)), '2026-12-14');
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});

test('deadline audit checks completion time and estimates Chinese time, duration, place, and credential', () => {
  const audited = auditScheduleAndNegotiation({
    snapshot: { start: 'same', goal: 'same', now: 0, deadline: 1440, edges: [], tasks: [] },
    routePlan: { status: 'ok', reason: '', stops: [], arrival: 0, skipped: [], advice: [] },
    hardDeadlineEvents: [{ id: 'ddl', title: 'submit', deadlineIso: '2026-12-08T12:00:00', durationMin: 60 }],
    proposedChanges: [{ eventId: 'ddl', fromStartMin: 630, toStartMin: 661, toDate: '2026-12-08' }],
  });
  assert.equal(audited.ddlLocked, true);
  const campus = { id: 'campus', nodes: [{ id: 'lib-id', name: 'Main Library', code: 'LIB', aliases: ['图书馆'] }] };
  const estimate = estimateEventLocally('明天下午三点去图书馆取快递，二十分钟，取件码 A123', campus, new Date('2026-12-08T08:00:00'));
  assert.equal(estimate.nodeId, 'lib-id');
  assert.equal(estimate.durationMin, 20);
  assert.equal(estimate.credential.code, 'A123');
});


