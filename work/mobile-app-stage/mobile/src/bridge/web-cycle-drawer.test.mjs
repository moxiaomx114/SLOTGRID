import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const planSource = readFileSync(new URL('../../../web_workbench/slotgrid/js/views/plan.js', import.meta.url), 'utf8');

function renderPlan(state = {}) {
  const managerEl = { innerHTML: '' };
  let sheetTitle = null;
  const grid = {
    actions: {}, views: {},
    state: {
      events: [], todayHabits: [], runSummaries: [], filter: 'all', pressure: 'balanced', manual: false,
      agentBusy: false, agentDetailsOpen: false, agentCommandText: '', agentResult: null,
      agentCommitFeedback: null,
      ...state,
    },
    btn(action, label, value = '', className = '') {
      return `<button type="button" class="${className}" data-action="${action}" data-value="${value}">${label}</button>`;
    },
    segment(_name, options, selected) {
      return '<div class="pressure-options">' + options.map(([value, label]) =>
        `<button data-value="${value}"${value === selected ? ' aria-pressed="true"' : ''}>${label}</button>`).join('') + '</div>';
    },
    sheet(_eyebrow, title) { sheetTitle = title; managerEl.innerHTML = ''; },
    patchHTML(el, html) { if (el) el.innerHTML = html; },
    visibleEvents() { return this.state.events; },
    localTodayIso() { return '2026-12-13'; },
    esc(value) { return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); },
    toast() {},
  };
  const doc = {
    addEventListener() {},
    querySelector: sel => (sel === '#overlay .preset-manager' ? managerEl : null),
  };
  runInNewContext(planSource, { window: { SLOTGRID: grid }, document: doc });
  return { grid, html: grid.views.plan(), getSheetHtml: () => managerEl.innerHTML, getSheetTitle: () => sheetTitle };
}

test('PLAN uses one unified natural-language input and removes the multi-day drawer', () => {
  const { html } = renderPlan();

  assert.equal((html.match(/id="agent-command-input"/g) || []).length, 1);
  assert.equal((html.match(/<textarea\b/g) || []).length, 1);
  assert.doesNotMatch(html, /TACTICAL COMMS|解析本句|一句话建任务并排时隙|⚡ 一键排多天|cycle-multi-open|cycle-preview/);
  assert.match(html, /今天好累少排一半/);
  assert.match(html, /下午不想动/);
  assert.match(html, /写实验报告60分再去取快递/);
  assert.match(html, /每天背单词30分/);
});

test('pressure controls appear before the secondary offline quick-plan action', () => {
  const { html } = renderPlan();

  assert.ok(html.indexOf('离线快排 →') < html.indexOf('松弛 50%'));
  assert.ok(html.indexOf('离线快排 →') < html.indexOf('均衡 65%'));
  assert.ok(html.indexOf('离线快排 →') < html.indexOf('冲刺 85%'));
});

test('plan exposes one yellow main action and opens preset management in a drawer sheet', () => {
  const { grid, html, getSheetHtml, getSheetTitle } = renderPlan();

  assert.equal((html.match(/class="agent-submit"/g) || []).length, 1);
  assert.match(html, /data-action="agent-dispatch"[^>]*>生成排程预览 →/);
  assert.match(html, /data-action="auto">离线快排 →/);
  assert.doesNotMatch(html, /class="preset-add-form"/);
  assert.match(html, /data-action="preset-manage"/);
  assert.match(html, /data-action="agent-suggest" data-value="今天好累少排一半"/);

  grid.actions['preset-manage']();
  const sheetHtml = getSheetHtml();
  assert.equal(getSheetTitle(), '管理预设');
  assert.match(sheetHtml, /class="preset-add-form"/);
  assert.match(sheetHtml, /data-action="preset-edit"/);
});

test('agent capsule expands stage trace and today habits expose check-in and skip actions', () => {
  const result = {
    mode: 'mobile_llm', source: 'mobile', rationale: '按可用空窗安排任务。',
    runId: 'run-1',
    stages: [{ label: '意图路由', agent: 'Orchestrator', engine: 'llm', model: 'phone-model',
      status: 'ok', durationMs: 12, summary: '识别为建任务', auditCodes: [] }],
    audit: { passed: true, revised: false, issues: [] },
    preview: { events: [], habitRules: [], habitInstances: [], blocks: [], adjustments: [], needsConfirm: false },
  };
  const { html } = renderPlan({
    agentResult: result,
    agentDetailsOpen: true,
    todayHabits: [{ id: 'habit-1', ruleId: 'rule-1', title: '背单词', durationMin: 30, status: 'planned' }],
  });

  assert.match(html, /data-action="agent-toggle-details" aria-expanded="true"/);
  assert.match(html, /class="agent-trace-detail"/);
  assert.match(html, /识别为建任务/);
  assert.match(html, /phone-model/);
  assert.match(html, /data-action="run-record"/);
  assert.match(html, /data-action="review"/);
  assert.match(html, /data-action="habit-done"/);
  assert.match(html, /data-action="habit-skip"/);
  assert.match(html, /今天跳过/);
});
