import { confirmAgentRun, dispatchAgent, horizonMatrix, llmStatus, runEvents, saveLlmConfig, testLlmConfig, undoPlanBatch } from "../api.js";

const PHASES = [
  { code: "01", name: "ROUTER", label: "路由", match: /orchestrator|router|路由/i },
  { code: "02", name: "STRUCT", label: "结构化", match: /structurer|结构化/i },
  { code: "03", name: "PLAN", label: "排程规划", match: /planner|规划|排程/i },
  { code: "04", name: "AUDIT", label: "确定性审计", match: /auditor|审计/i },
  { code: "05", name: "REV", label: "条件修订", match: /revision|修订/i, conditional: true },
];
const STAGE_STATUS = {
  ok: "完成", pass: "通过", passed: "通过", succeeded: "完成", success: "完成",
  blocked: "拦截", audit_blocked: "拦截", failed: "失败", fail: "失败",
  running: "执行中", pending: "等待", queued: "排队中", skipped: "跳过",
  fallback: "本地规则", revision: "已修订", revised: "已修订", requested: "待回传",
};

const EXAMPLES = [
  "每天背单词 30 分钟，工作日晚上",
  "周一三五跑步 45 分钟，安排未来一周",
  "明天下午前完成实验报告 60 分钟",
  "今天跳过背单词",
];

export function renderAgentControl(root, context) {
  root.className = "view agent-view";
  root.innerHTML = `
    <header class="view-header">
      <div><span class="eyebrow">L1 / AGENT COMMAND</span><h1>智能体总控台</h1></div>
      <details class="gateway-drawer"><summary><i class="status-lamp" data-gateway-lamp></i><span>LLM 网关状态</span><span class="tag" data-agent-connection>正在读取</span></summary><section class="panel stack">
        <div class="panel-title"><h2>本机模型连接</h2><small data-llm-source></small></div>
        <form class="agent-config stack" data-llm-form>
          <label class="field"><span>服务地址</span><input name="base_url" type="url" autocomplete="url" placeholder="OpenAI-compatible /v1 URL" required></label>
          <label class="field"><span>模型名称</span><input name="model" autocomplete="off" placeholder="deepseek-chat" required></label>
          <label class="field"><span>API Key</span><input name="api_key" type="password" autocomplete="new-password" placeholder="留空保留当前 Key"></label>
          <label class="field"><span>超时秒数</span><input name="timeout_sec" type="number" min="1" max="120" value="20" required></label>
          <div class="toolbar"><button class="signal-button" type="submit">保存本机配置</button><button type="button" data-llm-test>连通测试</button><button type="button" data-llm-clear>清除本地配置</button></div>
        </form><p class="status-line" data-llm-status aria-live="polite">配置 Key 仅存于桌面本机。</p>
      </section></details>
    </header>
    <section class="command-deck">
      <article class="command-input stack">
        <label class="field" for="agent-command">
          <span class="eyebrow">// COMMAND INPUT</span><strong>本次安排</strong>
          <textarea id="agent-command" data-agent-text rows="4" placeholder="描述待办、长期习惯或今天的安排"></textarea>
        </label>
        <div class="toolbar agent-examples" data-agent-examples aria-label="快捷场景"></div>
        <div class="toolbar command-actions">
          <span class="status-line" data-agent-status aria-live="polite"></span>
          <button class="signal-button agent-primary-action" type="button" data-agent-dispatch><span>开始推演并审计</span></button>
        </div>
      </article>
      <aside class="command-settings stack">
        <div><span class="eyebrow">// PARAMETERS</span><h2>推演参数</h2></div>
        <div class="grid-2">
          <label class="field"><span>日期</span><input data-agent-date type="date" required></label>
          <label class="field"><span>排程压力</span><select data-agent-pressure><option value="relaxed">宽松</option><option value="balanced" selected>均衡</option><option value="sprint">冲刺</option></select></label>
          <label class="field"><span>推演天数</span><input data-agent-horizon type="number" min="1" max="365" value="7" required></label>
          <label class="field"><span>截止日期（可选）</span><input data-agent-end-date type="date"></label>
        </div>
        <div class="toolbar agent-horizon-shortcuts" aria-label="推演范围快捷选择">
          ${[1, 7, 14, 30].map((days) => `<button type="button" data-agent-days="${days}">${days} 天</button>`).join("")}
          <button type="button" data-agent-cover>覆盖整个课表</button>
        </div>
      </aside>
    </section>
    <ol class="agent-flow" aria-label="智能体阶段" aria-live="polite">
      ${PHASES.map((phase, index) => `<li class="agent-phase${phase.conditional ? " is-conditional" : ""}" data-phase="${index}">
        <div class="agent-phase-heading"><i class="status-lamp" data-phase-lamp></i><span class="agent-phase-code">${phase.code}</span><strong>${phase.name}</strong><small>${phase.label}</small></div>
        <div class="agent-stage-readout"><span class="agent-engine-source" data-phase-engine>—</span><span data-phase-status data-state="standby">待命</span><output>—</output></div>
        <small class="agent-phase-summary" data-phase-summary></small>
      </li>`).join("")}
    </ol>
    <section class="panel stack approval-panel" data-agent-result hidden>
      <div class="panel-title"><div><span class="eyebrow">// PLAN REVIEW</span><h2>排程审批</h2></div><span class="tag" data-audit-status></span></div>
      <div class="review-metrics" aria-label="推演摘要">
        <div><strong data-review-changes>0</strong><span>拟排变更</span></div>
        <div><strong data-review-days>0</strong><span>受影响天数</span></div>
        <div><strong data-review-elapsed>—</strong><span>实测耗时 ms</span></div>
      </div>
      <div class="review-dates"><strong>受影响日期</strong><span data-agent-dates></span></div>
      <div class="review-diff"><table class="table"><thead><tr><th>变更项</th><th>排程前</th><th>排程后</th></tr></thead><tbody data-agent-changes></tbody></table></div>
      <div class="agent-engine-line" data-run-engine></div>
      <p data-agent-rationale></p>
      <p class="agent-tradeoffs" data-agent-tradeoffs></p>
      <details><summary>阶段轨迹与审计</summary><div class="agent-stage-list" data-agent-stages></div></details>
      <details><summary>查看任务、规则与排程预览</summary><pre class="evidence" data-agent-preview></pre></details>
      <div class="agent-errors" data-agent-errors></div>
      <div class="toolbar approval-actions">
        <span class="status-line" data-batch-status aria-live="polite"></span>
        <button class="signal-button" type="button" data-agent-confirm hidden>确认落盘</button>
        <button class="danger-button" type="button" data-agent-undo hidden>撤回批次</button>
      </div>
    </section>
    `;

  const statusLabel = root.querySelector("[data-llm-status]");
  const configForm = root.querySelector("[data-llm-form]");
  const resultPanel = root.querySelector("[data-agent-result]");
  const dispatchButton = root.querySelector("[data-agent-dispatch]");
  const confirmButton = root.querySelector("[data-agent-confirm]");
  const undoButton = root.querySelector("[data-agent-undo]");
  const commandStatus = root.querySelector("[data-agent-status]");
  let disposed = false;
  let latestRunId = "";
  let latestBatchId = "";
  let coverCourseTermSelected = false;
  let stageHistory = [];

  function updateRange() {
    const days = root.querySelector("[data-agent-end-date]").value ? "" : root.querySelector("[data-agent-horizon]").value;
    root.querySelectorAll("[data-agent-days]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.agentDays === days));
    });
    root.querySelector("[data-agent-cover]").setAttribute("aria-pressed", String(coverCourseTermSelected));
  }

  function sourceForEngine(engine) {
    if (["deterministic", "local_fallback", "local"].includes(engine)) return "LOCAL";
    if (engine === "llm") return "LLM";
    return engine ? String(engine).toUpperCase() : "—";
  }

  function acceptStageEvents(events = []) {
    for (const event of events) {
      if (!event.payload || !["agent_stage_started", "agent_stage_completed"].includes(event.phase)) continue;
      stageHistory.push({ ...event.payload, eventPhase: event.phase });
    }
    updateStages();
  }

  function updateStages() {
    root.querySelectorAll(".agent-phase").forEach((node) => {
      const phase = PHASES[Number(node.dataset.phase)];
      const matches = stageHistory.filter((stage) => phase.match.test(stage.agent || ""));
      const last = matches.at(-1);
      const completed = matches.filter((stage) => stage.eventPhase === "agent_stage_completed");
      const duration = completed.reduce((sum, stage) => sum + (Number(stage.duration_ms) || 0), 0);
      const status = last?.status || "standby";
      let state = "standby";
      if (["pass", "passed", "ok", "success", "succeeded", "revised", "revision", "fallback"].includes(status)) state = "online";
      else if (["blocked", "audit_blocked", "failed", "fail"].includes(status)) state = "blocked";
      else if (status === "running") state = "active";
      else if (status === "requested") state = "requested";
      node.dataset.state = state;
      node.querySelector("[data-phase-lamp]").dataset.state = state;
      const phaseStatus = node.querySelector("[data-phase-status]");
      phaseStatus.dataset.state = state;
      phaseStatus.textContent = state === "standby" ? "待命" : STAGE_STATUS[status] || status;
      node.querySelector("[data-phase-engine]").textContent = sourceForEngine(last?.engine);
      node.querySelector("output").textContent = completed.length && status !== "requested"
        ? `${Number(duration.toFixed(2))} ms` : "—";
      const summary = [...completed].reverse().find((stage) => stage.summary)?.summary || "";
      node.querySelector("[data-phase-summary]").textContent = summary;
      node.title = matches.map((stage) => `${stage.agent} / ${stage.status} / ${stage.duration_ms ?? "—"} ms`).join("\n");
    });
  }

  updateRange();
  for (const example of EXAMPLES) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "agent-example";
    button.textContent = example;
    button.addEventListener("click", () => { root.querySelector("[data-agent-text]").value = example; });
    root.querySelector("[data-agent-examples]").append(button);
  }
  root.querySelector("[data-agent-date]").value = localDate();

  for (const button of root.querySelectorAll("[data-agent-days]")) {
    button.addEventListener("click", () => {
      root.querySelector("[data-agent-horizon]").value = button.dataset.agentDays;
      root.querySelector("[data-agent-end-date]").value = "";
      coverCourseTermSelected = false;
      updateRange();
    });
  }
  root.querySelector("[data-agent-horizon]").addEventListener("input", () => {
    if (coverCourseTermSelected) root.querySelector("[data-agent-end-date]").value = "";
    coverCourseTermSelected = false;
  });
  root.querySelector("[data-agent-end-date]").addEventListener("change", () => { coverCourseTermSelected = false; });
  root.querySelector("[data-agent-date]").addEventListener("change", () => {
    if (coverCourseTermSelected) root.querySelector("[data-agent-end-date]").value = "";
    coverCourseTermSelected = false;
  });
  root.querySelector(".command-settings").addEventListener("input", updateRange);
  root.querySelector(".command-settings").addEventListener("change", updateRange);
  root.querySelector("[data-agent-cover]").addEventListener("click", async () => {
    const campusId = selectedCampus();
    if (!campusId) return context.toast("选择校区后才能读取课表覆盖范围。");
    try {
      const startDate = root.querySelector("[data-agent-date]").value;
      const matrix = await horizonMatrix(campusId, startDate, 7);
      root.querySelector("[data-agent-horizon]").value = matrix.suggestedTermDays;
      root.querySelector("[data-agent-end-date]").value = addDays(startDate, matrix.suggestedTermDays - 1);
      coverCourseTermSelected = true;
      updateRange();
    } catch (error) { context.toast(error.message); }
  });

  async function refreshGateway() {
    try {
      const status = await llmStatus();
      root.querySelector("[data-agent-connection]").textContent = status.configured ? `已配置 · ${status.provider}` : "本地规则降级可用";
      root.querySelector("[data-agent-connection]").className = `tag ${status.configured ? "ok" : "warn"}`;
      root.querySelector("[data-gateway-lamp]").dataset.state = status.configured ? "online" : "standby";
      root.querySelector("[data-llm-source]").textContent = `来源 ${status.source} · ${status.key_masked ? `Key ${status.key_masked}` : "未配置 Key"}`;
      if (status.base_url) configForm.elements.base_url.value = status.base_url;
      if (status.model) configForm.elements.model.value = status.model;
      statusLabel.textContent = status.configured ? "Key 仅在桌面本机配置文件或环境变量中读取。" : "未配置 Key 时使用本地确定性规划。";
    } catch (error) {
      statusLabel.textContent = error.message;
    }
  }

  configForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(configForm);
    const payload = { base_url: form.get("base_url").trim(), model: form.get("model").trim(),
      timeout_sec: Number(form.get("timeout_sec")) };
    const key = form.get("api_key").trim();
    if (key) payload.api_key = key;
    try {
      const status = await saveLlmConfig(payload);
      configForm.elements.api_key.value = "";
      statusLabel.textContent = status.configured ? `已保存到本机配置，Key 状态 ${status.key_masked}` : "配置已保存，请检查 Base URL、Model 和 Key。";
      await refreshGateway();
    } catch (error) {
      statusLabel.textContent = error.message;
    }
  });

  root.querySelector("[data-llm-test]").addEventListener("click", async () => {
    statusLabel.textContent = "正在测试连接…";
    try {
      const result = await testLlmConfig();
      statusLabel.textContent = result.ok ? `连接成功 · ${result.model} · ${Math.round(result.latency_ms)} ms` : result.error;
    } catch (error) {
      statusLabel.textContent = error.message;
    }
  });

  root.querySelector("[data-llm-clear]").addEventListener("click", async () => {
    try {
      const status = await saveLlmConfig({ clear: true });
      configForm.reset();
      statusLabel.textContent = `本地配置已清除，当前来源 ${status.source}`;
      await refreshGateway();
    } catch (error) {
      statusLabel.textContent = error.message;
    }
  });

  dispatchButton.addEventListener("click", async () => {
    const text = root.querySelector("[data-agent-text]").value.trim();
    if (!text) {
      context.toast("先输入一条待办、习惯或排程要求。");
      return;
    }
    dispatchButton.disabled = true;
    confirmButton.classList.remove("is-confirmed");
    stageHistory = [];
    updateStages();
    root.querySelector("[data-agent-status]").textContent = "正在推演…";
    try {
      const targetDate = root.querySelector("[data-agent-date]").value;
      const body = { text, date: targetDate,
        pressure: root.querySelector("[data-agent-pressure]").value,
        horizon_days: Number(root.querySelector("[data-agent-horizon]").value),
        campus_id: selectedCampus(), mode: "auto", async: true };
      if (targetDate === localDate()) {
        const now = new Date();
        body.now_min = now.getHours() * 60 + now.getMinutes();
      }
      if (coverCourseTermSelected) body.cover_course_term = true;
      else if (root.querySelector("[data-agent-end-date]").value) {
        body.end_date = root.querySelector("[data-agent-end-date]").value;
      }
      const response = await dispatchAgent(body);
      latestRunId = response.runId || response.run?.id || response.result?.runId || "";
      latestBatchId = response.result?.batchId || "";
      let current = response.run || { id: latestRunId, status: response.status };
      let afterSeq = Number(response.events?.nextAfterSeq) || 0;
      acceptStageEvents(response.events?.items || []);
      renderResult(response);
      while (latestRunId && ["queued", "running"].includes(current.status) && !disposed) {
        await new Promise((resolve) => setTimeout(resolve, 140));
        let page;
        do {
          page = await runEvents(latestRunId, afterSeq);
          acceptStageEvents(page.events?.items || []);
          afterSeq = Number(page.events?.nextAfterSeq) || afterSeq;
        } while (page.events?.hasMore && !disposed);
        current = page.run || current;
        renderResult({ run: current, result: current.result });
      }
      if (current.status === "failed") {
        commandStatus.textContent = current.error?.diagnostic || "推演执行失败";
      } else if (current.status === "audit_blocked") {
        commandStatus.textContent = "硬约束审计已拦截";
      } else if (current.status === "awaiting_confirm" || current.status === "succeeded") {
        commandStatus.textContent = "推演完成";
      } else if (disposed) {
        commandStatus.textContent = "阶段事件仍保存在运行记录中";
      } else {
        commandStatus.textContent = current.status || "推演结束";
      }
    } catch (error) {
      root.querySelector("[data-agent-status]").textContent = error.message;
    } finally {
      dispatchButton.disabled = false;
    }
  });

  function renderResult(response) {
    const result = response.result || response.run?.result || {};
    latestBatchId = result.batchId || result.batch?.batchId || latestBatchId;
    resultPanel.hidden = false;
    if (!stageHistory.length && result.stages?.length) {
      stageHistory = result.stages.map((stage) => ({ ...stage, eventPhase: "agent_stage_completed" }));
      updateStages();
    }
    const auditPassed = result.audit?.passed === true;
    const revised = (result.stages || []).some((stage) => stage.agent === "Controlled Revision"
      && ["revision", "revised", "ok", "pass"].includes(stage.status));
    const auditLabel = result.status === "audit_blocked" ? "拦截" : revised ? "自动修订通过" : auditPassed ? "PASS" : "等待确认";
    const auditTag = root.querySelector("[data-audit-status]");
    auditTag.textContent = `零记忆审计 ${auditLabel}`;
    auditTag.className = `tag ${result.status === "audit_blocked" ? "audit-flag" : auditPassed ? "ok" : "warn"}`;
    resultPanel.classList.toggle("is-audit-blocked", result.status === "audit_blocked");
    root.querySelector("[data-agent-rationale]").textContent = result.rationale || result.summary || "";
    const affectedDates = result.affected_dates || result.affectedDates || result.batch?.affectedDates || [];
    root.querySelector("[data-agent-dates]").textContent = affectedDates.length ? affectedDates.join(" / ") : "待审计结果返回";
    const changes = result.changes || result.diff || result.proposals || [];
    const proposedBlocks = result.blocks || [];
    const changedCount = changes.length || proposedBlocks.length;
    const uniqueAffectedDates = affectedDates.length ? affectedDates : [...new Set(proposedBlocks.map((block) => block.date).filter(Boolean))];
    root.querySelector("[data-review-changes]").textContent = String(changedCount);
    root.querySelector("[data-review-days]").textContent = String(uniqueAffectedDates.length);
    const elapsed = result.elapsed_ms ?? result.elapsedMs;
    root.querySelector("[data-review-elapsed]").textContent = Number.isFinite(Number(elapsed))
      ? Number(elapsed).toFixed(2) : "—";
    const changeRows = root.querySelector("[data-agent-changes]");
    changeRows.replaceChildren();
    for (const change of changes.slice(0, 12)) {
      const row = document.createElement("tr");
      for (const value of [change.title || change.eventId || change.id || "排程变更", change.before || change.from || "—", change.after || change.to || change.block?.date || "—"]) {
        const cell = document.createElement("td"); cell.textContent = typeof value === "object" ? JSON.stringify(value) : String(value); row.append(cell);
      }
      changeRows.append(row);
    }
    const engines = [...new Set((result.stages || []).map((stage) => stage.engine).filter(Boolean))];
    root.querySelector("[data-run-engine]").textContent = `来源 ${[...new Set(engines.map(sourceForEngine))].join(" / ") || "待回传"}  |  模型 ${(result.stages || []).map((stage) => stage.model).filter(Boolean).join("、") || "本地规则"}`;
    root.querySelector("[data-agent-tradeoffs]").textContent = (result.tradeoffs || []).join(" · ");
    const stages = root.querySelector("[data-agent-stages]");
    stages.replaceChildren();
    for (const stage of result.stages || []) {
      const capsule = document.createElement("details");
      capsule.className = "agent-stage";
      const summary = document.createElement("summary");
      const badge = document.createElement("span");
      const blockedAudit = /auditor|审计/i.test(stage.agent) && stage.status === "blocked";
      badge.className = `tag ${blockedAudit ? "audit-flag" : stage.status === "pass" || stage.status === "ok" ? "ok" : stage.status === "blocked" ? "bad" : "warn"}`;
      badge.textContent = stage.agent;
      const engine = document.createElement("span");
      engine.className = "agent-engine";
      engine.textContent = `${stage.engine}${stage.model ? ` · ${stage.model}` : ""} · ${stage.status} · ${stage.duration_ms} ms`;
      summary.append(badge, engine);
      const detail = document.createElement("p");
      detail.textContent = `输入摘要：${stage.input_summary || "阶段输入摘要不可用"}；输出摘要：${stage.output_summary || stage.summary}${stage.audit_codes?.length ? `；审计码：${stage.audit_codes.join(", ")}` : ""}`;
      capsule.append(summary, detail);
      stages.append(capsule);
    }
    root.querySelector("[data-agent-preview]").textContent = JSON.stringify({
      intent: result.intent, events: result.events, habit_rules: result.habit_rules,
      habit_instances: result.habit_instances, skip_instance: result.skip_instance, blocks: result.blocks,
      fallback_reason: result.fallback_reason,
    }, null, 2);
    const errors = root.querySelector("[data-agent-errors]");
    errors.replaceChildren();
    for (const issue of result.audit?.errors || []) {
      const line = document.createElement("p");
      line.textContent = `${issue.code} · ${issue.message}${issue.date ? ` · ${issue.date}` : ""}`;
      errors.append(line);
    }
    confirmButton.hidden = !(auditPassed && response.run?.status === "awaiting_confirm");
    undoButton.hidden = !latestBatchId;
    if (latestBatchId) root.querySelector("[data-batch-status]").textContent = `已写入批次 ${latestBatchId}`;
    else root.querySelector("[data-batch-status]").textContent = "";
  }

  confirmButton.addEventListener("click", async () => {
    if (!latestRunId) return;
    confirmButton.disabled = true;
    try {
      const response = await confirmAgentRun(latestRunId);
      latestBatchId = response.batchId;
      confirmButton.hidden = true;
      undoButton.hidden = false;
      root.querySelector("[data-batch-status]").textContent = `已确认 ${response.affected_dates?.join("、") || ""}，批次 ${latestBatchId}`;
      dispatchButton.classList.remove("is-confirmed");
      void dispatchButton.offsetWidth;
      dispatchButton.classList.add("is-confirmed");
      window.setTimeout(() => dispatchButton.classList.remove("is-confirmed"), 320);
    } catch (error) {
      context.toast(error.message);
    } finally {
      confirmButton.disabled = false;
    }
  });

  undoButton.addEventListener("click", async () => {
    if (!latestBatchId) return;
    undoButton.disabled = true;
    try {
      const response = await undoPlanBatch(latestBatchId);
      root.querySelector("[data-batch-status]").textContent = `批次已撤回 · ${response.affected_dates?.join("、") || ""}`;
      undoButton.hidden = true;
    } catch (error) {
      context.toast(error.message);
    } finally {
      undoButton.disabled = false;
    }
  });

  updateStages();
  void refreshGateway();
  return () => { disposed = true; };
}

function selectedCampus() {
  const value = document.querySelector("[data-campus]")?.value;
  return value && value !== "default" ? value : null;
}

function localDate() {
  const current = new Date();
  const offset = current.getTimezoneOffset() * 60_000;
  return new Date(current.getTime() - offset).toISOString().slice(0, 10);
}

function addDays(value, days) {
  const current = new Date(`${value}T12:00:00`);
  current.setDate(current.getDate() + days);
  const offset = current.getTimezoneOffset() * 60_000;
  return new Date(current.getTime() - offset).toISOString().slice(0, 10);
}
