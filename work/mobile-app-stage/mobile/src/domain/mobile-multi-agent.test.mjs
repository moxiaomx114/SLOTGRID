import assert from 'node:assert/strict';
import test from 'node:test';
import { calculatePlannerFreeRestMin, dispatchUnifiedAgentCommand, runMobileMultiAgentPipeline } from './mobile-multi-agent.ts';

test('planner free rest prefers the server total and accepts snake-case gap fields', () => {
  const gaps = [{ date: '2026-12-13', start_min: 480, end_min: 600 }];
  const planned = [{ date: '2026-12-13', start_min: 540, end_min: 570 }];
  assert.equal(calculatePlannerFreeRestMin(gaps, [], planned), 90);
  assert.equal(calculatePlannerFreeRestMin(gaps, [], planned, 42), 42);
  assert.equal(calculatePlannerFreeRestMin([], [], [], 0), 0);
});

const command = { text: '每天背单词30分，取件码 4-2-3081', date: '2026-12-13', pressure: 'balanced', campusId: 'campus-1' };

test('desktop gateway takes priority over configured mobile LLM', async () => {
  const calls = [];
  const result = await dispatchUnifiedAgentCommand(command, {
    desktop: async () => { calls.push('desktop'); return { run: { id: 'run-1' }, result: { status: 'awaiting_confirm', audit: { passed: true }, stages: [] } }; },
    hasMobileKey: async () => { calls.push('key-check'); return true; },
    mobile: async () => { calls.push('mobile'); throw new Error('should not run'); },
    local: async () => { calls.push('local'); throw new Error('should not run'); },
  });
  assert.deepEqual(calls, ['desktop']);
  assert.equal(result.mode, 'desktop_gateway');
  assert.equal(result.runId, 'run-1');
});

test('unavailable desktop falls back to phone LLM and an LLM failure becomes explicit local fallback', async () => {
  const calls = [];
  const mobileResult = { mode: 'mobile_llm', source: 'mobile', intent: {}, model: 'phone-model', rationale: '', tradeoffs: [],
    stages: [], audit: { passed: true, revised: false, issues: [] }, preview: { events: [], habitRules: [], habitInstances: [], blocks: [], adjustments: [], needsConfirm: true } };
  const phone = await dispatchUnifiedAgentCommand(command, {
    desktop: async () => { calls.push('desktop'); throw new Error('电脑端不可达'); },
    hasMobileKey: async () => true,
    mobile: async () => { calls.push('mobile'); return mobileResult; },
    local: async (_command, reason) => { calls.push('local'); return { ...mobileResult, mode: 'local_fallback', source: 'local', fallbackReason: reason }; },
  });
  assert.deepEqual(calls, ['desktop', 'mobile']);
  assert.equal(phone.mode, 'mobile_llm');

  calls.length = 0;
  const local = await dispatchUnifiedAgentCommand(command, {
    desktop: async () => { calls.push('desktop'); return null; },
    hasMobileKey: async () => true,
    mobile: async () => { calls.push('mobile'); throw new Error('网络失败'); },
    local: async (_command, reason) => { calls.push('local'); return { ...mobileResult, mode: 'local_fallback', source: 'local', fallbackReason: reason }; },
  });
  assert.deepEqual(calls, ['desktop', 'mobile', 'local']);
  assert.equal(local.mode, 'local_fallback');
  assert.match(local.fallbackReason, /LOCAL|网络失败|手机直连失败/);
});

test('mobile pipeline redacts pickup credentials and retries one audited plan once', async () => {
  const prompts = [];
  let planCalls = 0;
  let auditCalls = 0;
  const result = await runMobileMultiAgentPipeline(command, {
    date: command.date, pressure: command.pressure, campusId: command.campusId, events: [], gaps: [],
  }, {
    route: async (text) => { prompts.push(text); return { data: { intent: 'create_tasks' }, model: 'route', summary: '识别建任务' }; },
    structure: async (text) => { prompts.push(text); return { data: { title: '背单词' }, model: 'structure', summary: '创建习惯' }; },
    plan: async (_structure, _context, issues) => {
      planCalls += 1;
      if (issues.length) prompts.push(issues.join(','));
      return { data: { id: planCalls }, model: 'planner', rationale: '按空窗安排', tradeoffs: [] };
    },
    audit: async (_structure, plan) => {
      auditCalls += 1;
      return plan.id === 1
        ? { passed: false, issues: ['时间越界'], codes: ['OUT_OF_GAP'] }
        : { passed: true, issues: [], codes: [] };
    },
    toPreview: (_structure, plan, needsConfirm) => ({ events: [], habitRules: [], habitInstances: [],
      blocks: [plan.id], adjustments: [], needsConfirm }),
  });
  assert.equal(prompts.join('\n').includes('4-2-3081'), false);
  assert.equal(planCalls, 2);
  assert.equal(auditCalls, 2);
  assert.equal(result.mode, 'mobile_llm');
  assert.equal(result.audit.passed, true);
  assert.equal(result.audit.revised, true);
  assert.equal(result.preview.needsConfirm, true);
  assert.equal(result.stages.filter((stage) => stage.agent === 'Planner').length, 2);
});

test('clarify route exits before structure and planning with zero-time skipped stages', async () => {
  let structureCalls = 0, planCalls = 0;
  const result = await runMobileMultiAgentPipeline(command, {
    date: command.date, pressure: command.pressure, campusId: command.campusId, events: [], gaps: [],
  }, {
    route: async () => ({ data: { intent: 'clarify', clarify_question: '选择时间段',
      clarify_options: [{ label: '上午', prompt: '改到上午' }, { label: '晚上', prompt: '改到晚上' }] }, model: 'route', summary: '需要澄清' }),
    structure: async () => { structureCalls += 1; throw new Error('should not run'); },
    plan: async () => { planCalls += 1; throw new Error('should not run'); },
    audit: async () => ({ passed: true, issues: [], codes: [] }),
    toPreview: () => { throw new Error('should not run'); },
  });
  assert.equal(structureCalls, 0);
  assert.equal(planCalls, 0);
  assert.deepEqual(result.stages.map(stage => stage.status), ['ok', 'skipped', 'skipped', 'idle']);
  assert.deepEqual(result.stages.slice(1).map(stage => stage.durationMs), [0, 0, 0]);
  assert.equal(result.clarifyOptions.length, 2);
});

test('no mobile key returns an explicitly labeled deterministic fallback', async () => {
  const result = await dispatchUnifiedAgentCommand(command, {
    desktop: async () => null,
    hasMobileKey: async () => false,
    mobile: async () => { throw new Error('should not run'); },
    local: async (_command, reason) => ({ mode: 'local_fallback', source: 'local', intent: null,
      model: 'deterministic-local', rationale: `LOCAL FALLBACK：${reason}`, tradeoffs: [], stages: [],
      audit: { passed: true, revised: false, issues: [] },
      preview: { events: [], habitRules: [], habitInstances: [], blocks: [], adjustments: [], needsConfirm: true },
      fallbackReason: reason }),
  });
  assert.equal(result.mode, 'local_fallback');
  assert.match(result.rationale, /LOCAL FALLBACK/);
});
