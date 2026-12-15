import test from 'node:test';
import assert from 'node:assert/strict';
import { assertProviderKeyOrigin, cleanBaseUrl, extractOpenAiMessageText, parseJsonObject, requestOpenAiJson } from './openai-compatible.ts';
import { redactEventCredentials } from './planner-v2.ts';
import { normalizeIsoDate, normalizeLlmScheduleCourses, weekDate } from './schedule-intelligence.ts';
import { createCustomCampus, mergeMappedPlacesAndEdges, exportCampusShareJson, importCampusShareJson } from './custom-campus.ts';
import { executeMultiAgentDispatch } from './multi-agent-dispatch.ts';
import { resolveActiveCampus } from './custom-campus.ts';

test('OpenAI compatible response extracts JSON from markdown and surrounding prose', () => {
  assert.deepEqual(parseJsonObject('结果如下 ```json\n{"ok":true,"text":"brace } is text"}\n``` done'), { ok: true, text: 'brace } is text' });
});

test('JSON extraction skips stray braces and tries each JSON fence before prose', () => {
  assert.deepEqual(parseJsonObject('前文 { 未闭合，接着 {无效}，答案 {"ok":true}'), { ok: true });
  const fenced = '<think>推理示例 {"draft":true}\n```json\n{坏示例}\n```\n```JSON\n{"ok":true}\n```';
  assert.deepEqual(parseJsonObject(fenced), { ok: true });
  assert.deepEqual(parseJsonObject('<think>先推理 {"draft":true}\n最终结果\n{"ok":true}'), { ok: true });
  assert.deepEqual(parseJsonObject('<think>{"items":[\n{"name":"A"}\n]}'), { items: [{ name: 'A' }] });
  assert.throws(() => parseJsonObject('结果 {"course":'), /不完整.*截断/);
});

const flashRequest = { apiKey: 'test-key', baseUrl: 'https://api.deepseek.com/chat/completions', model: 'deepseek-flash',
  systemPrompt: '只返回 JSON', userPrompt: '{"ok":true}', timeoutMs: 1000 };
const chatSuccess = () => Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });

test('DeepSeek Chat sets JSON mode and only applies explicit thinking settings on official hosts', async () => {
  const requests = [
    [flashRequest.baseUrl, 'disabled', undefined, { response_format: { type: 'json_object' }, thinking: { type: 'disabled' } }],
    ['https://beta.deepseek.com/chat/completions', 'enabled', false, { thinking: { type: 'enabled' } }],
    [flashRequest.baseUrl, undefined, undefined, { response_format: { type: 'json_object' } }],
    ['https://api.deepseek.com.relay.example/v1', 'disabled', undefined, { response_format: { type: 'json_object' } }],
    ['https://relay.example/v1', 'enabled', false, {}],
  ];
  for (const [baseUrl, thinkingMode, jsonMode, expected] of requests) {
    const result = await requestOpenAiJson({ ...flashRequest, baseUrl, thinkingMode, jsonMode, fetcher: async (_url, init) => {
      const { model, stream, messages, ...options } = JSON.parse(init.body);
      assert.equal(model, 'deepseek-flash');
      assert.equal(stream, false);
      assert.equal(messages.length, 2);
      assert.deepEqual(options, expected);
      return chatSuccess();
    } });
    assert.deepEqual(result.data, { ok: true });
  }
});

test('HTTP 400 retries once without Chat compatibility fields', async () => {
  const bodies = [];
  const result = await requestOpenAiJson({ ...flashRequest, thinkingMode: 'disabled', fetcher: async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return bodies.length === 1 ? new Response(null, { status: 400 }) : chatSuccess();
  } });
  assert.deepEqual(result.data, { ok: true });
  assert.equal(bodies.length, 2);
  const { thinking, response_format: format, ...basic } = bodies[0];
  assert.deepEqual(thinking, { type: 'disabled' });
  assert.deepEqual(format, { type: 'json_object' });
  assert.deepEqual(bodies[1], basic);

  for (const [path, jsonMode, expectedCalls] of [['/chat/completions', true, 2], ['/chat/completions', false, 1], ['/responses', true, 1]]) {
    let calls = 0;
    await assert.rejects(requestOpenAiJson({ ...flashRequest, baseUrl: 'https://relay.example' + path, jsonMode,
      fetcher: async () => { calls++; return new Response(null, { status: 400 }); },
    }), /HTTP 400/);
    assert.equal(calls, expectedCalls);
  }
});

test('reasoning blocks and response formats are handled before JSON decoding', async () => {
  const text = '<THINK>{"wrong":true}</THINK>思考完毕<think>{"wrong":2}</think>\n{"ok":true}';
  assert.deepEqual(parseJsonObject(text), { ok: true });
  assert.equal(extractOpenAiMessageText({ choices: [{ message: { content: [{ type: 'text', text }] } }] }), text);
  assert.equal(extractOpenAiMessageText({ output_text: text }), text);
  const result = await requestOpenAiJson({
    apiKey: 'test-key', baseUrl: 'provider.example/v1/responses', model: 'test', systemPrompt: '规则', userPrompt: '任务', thinkingMode: 'enabled',
    timeoutMs: 1000, fetcher: async (url, init) => {
      assert.equal(url, 'https://provider.example/v1/responses');
      assert.deepEqual(JSON.parse(init.body), { model: 'test', stream: false, instructions: '规则', input: '任务' });
      return Response.json({ output: [{ content: [{ type: 'output_text', text }] }] });
    },
  });
  assert.deepEqual(result.data, { ok: true });
});

test('provider origin protects stored keys and allows cleartext only on private hosts', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]', '10.3.4.5', '192.168.0.3', '172.31.4.5']) {
    assert.match(cleanBaseUrl('http://' + host + ':1234/v1'), /^http:/);
  }
  for (const host of ['public.example', '172.32.4.5']) {
    assert.throws(() => cleanBaseUrl('http://' + host), /必须使用 HTTPS/);
  }
  assert.throws(() => assertProviderKeyOrigin('https://old.example/v1', 'https://new.example/v1', 'stored'), /接口域名已变更/);
  assert.doesNotThrow(() => assertProviderKeyOrigin('https://old.example/v1', 'https://new.example/v1', 'stored', 'fresh'));
  assert.doesNotThrow(() => assertProviderKeyOrigin('https://old.example/v1', 'https://old.example/v2', 'stored'));
});

test('event estimator redacts collected credentials and repeated values before sending', () => {
  const redacted = redactEventCredentials('取件码 A-123，再核对 A-123，取餐码 B234，预约号 98765');
  assert.equal(redacted.credential.code, 'A-123');
  assert.doesNotMatch(redacted.text, /A-123|B234|98765/);
  assert.equal(redacted.text.match(/\[已脱敏凭证\]/g).length, 4);
});

test('retry is bounded and honors cancellation during backoff', async () => {
  const request = { apiKey: 'test-key', baseUrl: 'https://provider.example', model: 'test',
    systemPrompt: 's', userPrompt: 'u', timeoutMs: 2500, retryTransient: true };
  let calls = 0;
  await assert.rejects(requestOpenAiJson({ ...request, fetcher: async () => {
    calls++;
    return new Response(null, { status: 503 });
  } }), /HTTP 503/);
  assert.equal(calls, 2);
  calls = 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30);
  try {
    await assert.rejects(requestOpenAiJson({ ...request, signal: controller.signal, fetcher: async () => {
      calls++;
      return new Response(null, { status: 429 });
    } }), /已取消/);
    assert.equal(calls, 1);
  } finally {
    clearTimeout(timer);
  }
});

test('OpenAI compatible request reports actual model and clear timeout and HTTP errors', async () => {
  await assert.rejects(requestOpenAiJson({ apiKey: '', baseUrl: 'https://example.invalid', model: 'm', systemPrompt: 's', userPrompt: 'u', timeoutMs: 1000 }), /请先在「我的」页配置大模型 API Key/);
  const response = await requestOpenAiJson({ apiKey: 'test-key', baseUrl: 'https://example.invalid/chat/completions', model: 'configured-model', systemPrompt: 's', userPrompt: 'u', timeoutMs: 1000, fetcher: async () => new Response(JSON.stringify({ model: 'returned-model', choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 }) });
  assert.equal(response.data.ok, true);
  assert.equal(response.model, 'returned-model');
  await assert.rejects(requestOpenAiJson({ apiKey: 'test-key', baseUrl: 'https://example.invalid', model: 'm', systemPrompt: 's', userPrompt: 'u', timeoutMs: 10, fetcher: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))) }), /超时/);
  await assert.rejects(requestOpenAiJson({ apiKey: 'test-key', baseUrl: 'https://example.invalid', model: 'm', systemPrompt: 's', userPrompt: 'u', timeoutMs: 1000, fetcher: async () => new Response('', { status: 401 }) }), /HTTP 401/);
});

test('LLM derived term dates are normalized and clamped before Date conversion', () => {
  assert.equal(normalizeIsoDate('not-a-date'), '2026-09-07');
  assert.equal(normalizeIsoDate('2026-02-31'), '2026-09-07');
  assert.equal(weekDate('2026-09-07', 999, 99), '2027-04-04');
  const courses = normalizeLlmScheduleCourses([{ title: '课程', weekdays: [1], weeksText: '第1-3周', startTime: '08:00', endTime: '09:30', building: '新教学楼' }, { title: '错误时间', weekdays: [8], weeksText: '999周', startTime: '99:99', endTime: '09:30', building: '忽略' }], 'bad-date');
  assert.equal(courses.length, 1);
  assert.equal(courses[0].valid_from, '2026-09-07');
  const alternatingWeeks = normalizeLlmScheduleCourses([{ title: '单双周示例', weekdays: [1], weeksText: '1,3,5', startTime: '08:00', endTime: '09:00', building: '教学楼' }], '2026-09-07');
  assert.deepEqual(alternatingWeeks.map(({ valid_from, valid_to }) => [valid_from, valid_to]), [['2026-09-07', '2026-09-07'], ['2026-09-21', '2026-09-21'], ['2026-10-05', '2026-10-05']]);

  const oddRange = normalizeLlmScheduleCourses([{ title: '单周实验', weekdays: [1], weeksText: '1-6周(单)', startTime: '08:00', endTime: '09:30', building: '实验楼' }], '2026-09-07');
  assert.deepEqual(oddRange.map(({ valid_from, valid_to }) => [valid_from, valid_to]), [['2026-09-07', '2026-09-07'], ['2026-09-21', '2026-09-21'], ['2026-10-05', '2026-10-05']]);

  const evenRange = normalizeLlmScheduleCourses([{ title: '双周实验', weekdays: [1], weeksText: '2-6双周', startTime: '10:00', endTime: '11:30', building: '实验楼' }], '2026-09-07');
  assert.deepEqual(evenRange.map(({ valid_from, valid_to }) => [valid_from, valid_to]), [['2026-09-14', '2026-09-14'], ['2026-09-28', '2026-09-28'], ['2026-10-12', '2026-10-12']]);

  const splitAndDedup = normalizeLlmScheduleCourses([
    { title: '概论', weekdays: [5], weeksText: '1-4周,6-8周', startTime: '09:40', endTime: '11:15', building: '李四光教学楼' },
    { title: '概论', weekdays: [5], weeksText: '1-4周', startTime: '09:40', endTime: '11:15', building: '李四光教学楼' },
  ], '2026-09-07');
  assert.equal(splitAndDedup.length, 2);
});

test('three-tier orchestration calls supervisor, mapper, deterministic planner, and auditor in order', async () => {
  const campus = createCustomCampus('任意大学', '新校区');
  const resolved = resolveActiveCampus(campus.id, [{ ...campus, places: [{ name: '宿舍', kind: 'dorm', aliases: [] }, { name: '教学楼', kind: 'teaching', aliases: [] }], edges: [{ from: '宿舍', to: '教学楼', walkMinutes: 60 }] }]);
  const order = [];
  const result = await executeMultiAgentDispatch('宿舍出发先取快递再上课', resolved, { start: '宿舍', goal: '教学楼', now: '12:00', classTime: '14:00', buffer: 10, tasks: [] }, {
    supervisor: async () => { order.push('supervisor'); return { model: 'mock-supervisor', latencyMs: 12, data: { schoolHint: '任意大学', start: '宿舍', goal: '教学楼', now: '12:00', classTime: '14:00', buffer: 10, mobility: 'walk', errands: [{ label: '取快递', place: '驿站', service: 6, queue: 5, required: true }], unknownPlaces: ['驿站'], reasoning: '先补录驿站再规划。' } }; },
    mapper: async () => { order.push('mapper'); return { model: 'mock-mapper', latencyMs: 18, data: { places: [{ name: '驿站', kind: 'parcel', aliases: [] }], edges: [{ from: '宿舍', to: '驿站', walkMinutes: 5 }, { from: '驿站', to: '教学楼', walkMinutes: 8 }], summary: '已估算驿站步行时间。' } }; },
    auditor: async (_snapshot, route, issues) => { order.push('auditor'); return { model: 'mock-auditor', latencyMs: 8, data: { advice: `路线状态 ${route.status}`, issues } }; },
  });
  assert.deepEqual(order, ['supervisor', 'mapper', 'auditor']);
  assert.equal(result.plan.status, 'ok');
  assert.equal(result.snapshot.tasks[0].place, '驿站');
  assert.equal(result.updatedCampus.places[0].name, '驿站');
  assert.deepEqual(result.trace.steps.map(({ roleCode }) => roleCode), ['SUPERVISOR', 'MAPPER', 'PLANNER', 'AUDITOR']);
  assert.equal(result.trace.steps[0].latencyMs, 12);
});

test('custom campus mapping merges valid links and share import excludes dorm privacy data', () => {
  let campus = createCustomCampus('武汉大学', '信息学部');
  campus = { ...campus, places: [{ name: '宿舍', kind: 'dorm', aliases: [] }, { name: '一教', kind: 'teaching', aliases: [] }] };
  campus = mergeMappedPlacesAndEdges(campus, { places: [{ name: '图书馆', kind: 'other', aliases: ['馆'] }], edges: [{ from: '一教', to: '图书馆', walkMinutes: 8 }, { from: '一教', to: '图书馆', walkMinutes: 0 }] });
  assert.equal(campus.edges.length, 1);
  const shared = importCampusShareJson(exportCampusShareJson(campus));
  assert.deepEqual(shared.places.map(({ name }) => name), ['一教', '图书馆']);
});
