import { benchmarkSummary, evidence, health, isConnected, maintainSandbox, patchRun, run, runs } from "../api.js";
import { label } from "../labels.js";

function localizeValue(value) {
  if (Array.isArray(value)) return value.map(localizeValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [label(key), localizeValue(item)]));
  }
  return typeof value === "string" ? label(value) : value;
}

function displayValue(value) {
  return JSON.stringify(localizeValue(value), null, 2) || "暂无数据";
}

export function renderBlackbox(root, context) {
  root.innerHTML = `<div class="view blackbox-view"><div class="view-header"><div><div class="eyebrow">L4 / BLACKBOX &amp; BENCHMARK</div><h1>多级智能体黑匣与证据</h1></div><div class="toolbar"><select data-kind-filter><option value="">全部任务类型</option><option value="weekly_whatif">七日推演</option><option value="sandbox_ingest">课表导入</option><option value="group_collab">小组协作</option><option value="shadow_evolution">影子进化</option><option value="agent_dispatch">多级智能体</option><option value="benchmark">基准测试</option></select><select data-status-filter><option value="">全部运行状态</option><option value="running">运行中</option><option value="awaiting_confirm">待确认</option><option value="awaiting_handoff">待人工处理</option><option value="succeeded">已完成</option><option value="failed">失败</option><option value="stopped">已停止</option><option value="rejected">已拒绝</option></select><select data-run-select><option>正在加载运行记录…</option></select><button data-stop-run disabled>停止任务</button><button data-export-json>导出运行 JSON</button><button data-export-md>导出运行 Markdown</button></div></div>
    <section class="panel stack"><div class="panel-title"><div><span class="eyebrow">// BENCHMARK SUMMARY</span><h2>基准评测摘要</h2></div><div class="toolbar"><button data-summary-refresh>刷新指标</button><button data-summary-json>导出摘要 JSON</button><button data-summary-md>导出摘要 Markdown</button></div></div><div class="benchmark-metrics" data-benchmark-summary><div class="empty">正在汇总真实运行历史与确定性校验样例。</div></div></section>
    <div class="step-strip" data-sop>${["accept", "plan", "execute", "audit", "rework", "deliver", "close"].map((step) => `<button data-step="${step}">${label(step)}</button>`).join("")}</div>
    <section class="panel stack is-hidden" data-agent-trace><div class="panel-title"><div><span class="eyebrow">// AGENT RUN</span><h2>智能体阶段轨迹</h2></div><span class="tag" data-trace-engine></span></div><div class="stage-bars" data-stage-bars></div><div class="agent-stage-list" data-trace-stages></div><div class="audit-comparison" data-audit-comparison></div></section>
    <div class="grid-3"><section class="panel"><h2>沙箱边界</h2><div class="stack" data-boundaries><div class="status-line">正在检查运行环境…</div></div><div class="toolbar"><button data-maintenance="cleanup" disabled>清理沙箱</button><button data-maintenance="rebuild" disabled>重建沙箱</button></div></section><section class="panel stack"><h2>运行事件</h2><div class="summary-card" data-event-summary>选择一条运行记录，查看阶段事件。</div><details><summary>原始事件 JSON</summary><pre class="evidence" data-event>选择一条运行记录，查看阶段事件。</pre></details></section><section class="panel stack"><h2>运行证据</h2><div class="summary-card" data-evidence-summary>选择一条运行记录，加载脱敏证据。</div><details><summary>原始证据 JSON</summary><pre class="evidence" data-evidence>选择一条运行记录，加载脱敏证据。</pre></details></section></div><section class="panel"><div class="panel-title"><h2>三方基线</h2><small data-baseline-status>基准证据尚未加载。</small></div><div class="grid-3" data-baselines><pre class="evidence">单智能体</pre><pre class="evidence">多智能体</pre><pre class="evidence">时隙协议</pre></div></section></div>`;

  const select = root.querySelector("[data-run-select]");
  const stepButtons = root.querySelectorAll("[data-step]");
  let selectedId = "";
  let currentRun = null;
  let currentEvents = [];
  let activeStep = "";

  async function loadRuns() {
    try {
      const query = new URLSearchParams();
      const kind = root.querySelector("[data-kind-filter]").value;
      const status = root.querySelector("[data-status-filter]").value;
      if (kind) query.set("kind", kind);
      if (status) query.set("status", status);
      const result = await runs(query.toString() ? `?${query}` : "");
      select.replaceChildren(...result.items.map((item) => {
        const option = document.createElement("option");
        option.value = item.id;
        option.textContent = `${label(item.kind)} / ${label(item.status)} / ${item.id.slice(0, 8)}`;
        return option;
      }));
      if (!result.items.length) {
        select.add(new Option("暂无运行记录", ""));
        selectedId = "";
        root.querySelector("[data-event-summary]").textContent = "暂无可查看的运行事件。";
        root.querySelector("[data-evidence-summary]").textContent = "暂无可查看的证据。";
        return;
      }
      selectedId = result.items.find((item) => item.id === selectedId)?.id || result.items[0].id;
      select.value = selectedId;
      await loadSelectedRun();
    } catch (error) { context.toast(error.message); }
  }

  function showStep(step) {
    activeStep = step;
    stepButtons.forEach((button) => { button.dataset.active = button.dataset.step === step; });
    const events = currentEvents.filter((item) => item.step === step);
    root.querySelector("[data-event-summary]").textContent = events.length
      ? events.map((item) => `序号 ${item.seq} / ${label(item.phase)} / 第 ${item.roundNo ?? "—"} 轮 / ${label(item.actor)} · ${item.message || "阶段事件已记录"}`).join("\n")
      : `此任务的「${label(step)}」阶段暂无记录。`;
    root.querySelector("[data-event]").textContent = events.length ? displayValue(events) : "暂无原始事件。";
  }

  async function loadSelectedRun() {
    if (!select.value) return;
    selectedId = select.value;
    const payload = await run(selectedId);
    currentRun = payload.run;
    currentEvents = payload.events?.items || [];
    root.querySelector("[data-stop-run]").disabled = !["queued", "running"].includes(currentRun.status);
    const active = currentRun.currentStep || currentEvents.at(-1)?.step || "accept";
    showStep(activeStep || active);
    const result = currentRun.result || {};
    const trace = root.querySelector("[data-agent-trace]");
    trace.classList.toggle("is-hidden", currentRun.kind !== "agent_dispatch");
    if (currentRun.kind === "agent_dispatch") renderAgentTrace(result);
    root.querySelector("[data-baseline-status]").textContent = currentRun.kind === "benchmark"
      ? "基准证据" : "仅基准测试任务提供基线对比。";
    const comparison = result.baselineComparison || {};
    const lanes = ["single_agent", "multi_agent", "slotgrid"];
    root.querySelector("[data-baselines]").innerHTML = lanes.map((lane) =>
      `<pre class="evidence">${label(lane)}\n${displayValue(comparison[lane] || { status: "unavailable" })}</pre>`).join("");
    const body = await evidence(selectedId, "json");
    root.querySelector("[data-evidence-summary]").textContent = summarizeEvidence(body);
    root.querySelector("[data-evidence]").textContent = displayValue(body);
  }

  function summarizeEvidence(body) {
    const source = body?.evidence || body?.items || body;
    if (!source) return "暂无脱敏证据。";
    const keys = Object.keys(source || {});
    return `已加载脱敏证据 · ${keys.length} 个字段 · 可展开查看原始 JSON`;
  }

  function renderAgentTrace(result) {
    const stages = Array.isArray(result.stages) ? result.stages : [];
    const engines = [...new Set(stages.map((stage) => stage.engine).filter(Boolean))];
    const bars = root.querySelector("[data-stage-bars]");
    bars.replaceChildren();
    const max = Math.max(1, ...stages.map((stage) => Number(stage.duration_ms) || 0));
    stages.forEach((stage) => {
      const row = document.createElement("div"); row.className = "stage-bar-row";
      const labelNode = document.createElement("span"); labelNode.textContent = stage.agent || "阶段";
      const track = document.createElement("div"); track.className = "stage-bar-track";
      const fill = document.createElement("i"); fill.style.width = `${Math.max(3, ((Number(stage.duration_ms) || 0) / max) * 100)}%`; track.append(fill);
      const value = document.createElement("output"); value.textContent = `${Number(stage.duration_ms || 0).toFixed(2)} ms`;
      row.append(labelNode, track, value); bars.append(row);
    });
    root.querySelector("[data-trace-engine]").textContent = engines.join(" / ") || "引擎信息缺失";
    const host = root.querySelector("[data-trace-stages]"); host.replaceChildren();
    stages.forEach((stage, index) => {
      const row = document.createElement("details"); row.className = "agent-stage"; row.open = true;
      const summary = document.createElement("summary");
      const badge = document.createElement("span");
      const blockedAudit = /auditor|审计/i.test(stage.agent) && stage.status === "blocked";
      badge.className = `tag ${blockedAudit ? "audit-flag" : stage.status === "pass" || stage.status === "ok" ? "ok" : stage.status === "blocked" ? "bad" : "warn"}`;
      badge.textContent = `${index + 1} / ${stage.agent}`;
      const detail = document.createElement("span"); detail.className = "agent-engine";
      detail.textContent = `${stage.engine || "unknown"}${stage.model ? ` / ${stage.model}` : ""} / ${stage.status} / ${Number(stage.duration_ms || 0).toFixed(2)} ms`;
      summary.append(badge, detail);
      const body = document.createElement("p");
      body.textContent = `${stage.input_summary || "阶段输入摘要不可用"} → ${stage.output_summary || stage.summary || "暂无阶段摘要"}${stage.audit_codes?.length ? ` / 审计码 ${stage.audit_codes.join(", ")}` : ""}`;
      row.append(summary, body); host.append(row);
    });
    const comparison = result.auditComparison || {};
    const before = comparison.before || result.audit || {};
    const after = comparison.after || result.audit || {};
    root.querySelector("[data-audit-comparison]").textContent = `零记忆审计 / 初次 ${before.passed ? "通过" : "拦截"}（${(before.errors || []).length} 项） → 最终 ${after.passed ? "通过" : "拦截"}（${(after.errors || []).length} 项）${comparison.revisionApplied ? " / 自动修订后复核" : ""}`;
  }

  async function loadBenchmarkSummary() {
    try {
      const summary = await benchmarkSummary();
      const host = root.querySelector("[data-benchmark-summary]"); host.replaceChildren();
      const rows = [
        ["LLM 命中率", summary.llmHitRate], ["首次审计通过率", summary.firstAuditPassRate],
        ["自动修订救回率", summary.revisionRescueRate], ["零硬冲突达标率", summary.zeroHardConflictRate],
        ["阶段平均耗时", summary.meanElapsedMs == null ? null : `${summary.meanElapsedMs.toFixed(2)} ms`],
        ["运行数 / 审计数", `${summary.runCount} / ${summary.auditedRunCount}`],
        ["确定性样例", summary.deterministicSample?.status || "暂无"],
        ["基准样例", `${summary.benchmarkCases?.passed || 0} / ${summary.benchmarkCases?.total || 0}`],
      ];
      rows.forEach(([name, value]) => {
        const item = document.createElement("div"); item.className = "benchmark-metric";
        const labelNode = document.createElement("span"); labelNode.textContent = name;
        const valueNode = document.createElement("strong");
        valueNode.textContent = typeof value === "number" && name !== "运行数 / 审计数" ? `${(value * 100).toFixed(1)}%` : value ?? "暂无";
        if (name === "阶段平均耗时" && value != null) valueNode.textContent = value;
        item.append(labelNode, valueNode); host.append(item);
      });
      root.querySelector("[data-baseline-status]").textContent = `${summary.runCount} 次智能体运行 / ${summary.deterministicSample?.status || "暂无"} 确定性样例`;
      root.querySelector("[data-baselines]").previousElementSibling.textContent = `确定性对照与真实运行样本 / ${summary.benchmarkCases?.passed || 0} / ${summary.benchmarkCases?.total || 0} 基准用例`;
    } catch (error) { context.toast(error.message); }
  }

  async function downloadBenchmarkSummary(format) {
    try {
      const body = await benchmarkSummary(format);
      const content = typeof body === "string" ? body : JSON.stringify(body, null, 2);
      const type = format === "json" ? "application/json" : "text/markdown";
      const link = document.createElement("a"); link.href = URL.createObjectURL(new Blob([content], { type }));
      link.download = `slotgrid-benchmark-summary.${format === "json" ? "json" : "md"}`; link.click(); URL.revokeObjectURL(link.href);
    } catch (error) { context.toast(error.message); }
  }

  function downloadEvidence(format) {
    return evidence(selectedId, format).then((body) => {
      const content = typeof body === "string" ? body : JSON.stringify(body, null, 2);
      const type = format === "json" ? "application/json" : "text/markdown";
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([content], { type }));
      link.download = `slotgrid-${selectedId}.${format === "json" ? "json" : "md"}`;
      link.click();
      URL.revokeObjectURL(link.href);
    }).catch((error) => context.toast(error.message));
  }

  root.querySelectorAll("[data-step]").forEach((button) => button.addEventListener("click", () => showStep(button.dataset.step)));
  select.addEventListener("change", () => loadSelectedRun().catch((error) => context.toast(error.message)));
  root.querySelector("[data-kind-filter]").addEventListener("change", loadRuns);
  root.querySelector("[data-status-filter]").addEventListener("change", loadRuns);
  root.querySelector("[data-stop-run]").addEventListener("click", async () => {
    if (!currentRun || !["queued", "running"].includes(currentRun.status)) return;
    try {
      currentRun = (await patchRun(currentRun.id, { expectedRevision: currentRun.revision, action: "cancel" })).run;
      await loadRuns();
    } catch (error) { context.toast(error.message); }
  });
  root.querySelector("[data-export-json]").addEventListener("click", () => downloadEvidence("json"));
  root.querySelector("[data-export-md]").addEventListener("click", () => downloadEvidence("markdown"));
  root.querySelector("[data-summary-refresh]").addEventListener("click", loadBenchmarkSummary);
  root.querySelector("[data-summary-json]").addEventListener("click", () => downloadBenchmarkSummary("json"));
  root.querySelector("[data-summary-md]").addEventListener("click", () => downloadBenchmarkSummary("markdown"));
  root.querySelectorAll("[data-maintenance]").forEach((button) => button.addEventListener("click", async () => {
    try {
      const result = await maintainSandbox(button.dataset.maintenance);
      context.toast(result.available ? "沙箱维护已完成。" : "此设备当前无法执行沙箱维护。");
    } catch (error) { context.toast(error.message); }
  }));

  if (isConnected()) {
    loadBenchmarkSummary();
    health().then((value) => {
      const capabilities = value.capabilities || {};
      const sandbox = capabilities.sandbox || {};
      const maintenance = capabilities.maintenance || {};
      const docker = sandbox.docker || {};
      const windows = sandbox.windows || {};
      const maintenanceReady = Boolean(maintenance.cleanup || maintenance.rebuild);
      root.querySelector("[data-boundaries]").innerHTML = `<div class="status-line"><span class="tag">文件访问</span>${windows.acl ? "Windows 作业访问控制" : label(sandbox.activeBackend || "unavailable")}</div><div class="status-line"><span class="tag">命令与网络</span>${label(sandbox.activeBackend || "unavailable")}</div><div class="status-line"><span class="tag">时间与资源</span>${windows.jobObject ? "Windows 作业对象已启用" : "受限工作进程"}</div><div class="status-line">容器服务 ${docker.daemonReachable ? "可用" : "不可用"}</div>`;
      root.querySelectorAll("[data-maintenance]").forEach((button) => { button.disabled = !maintenance[button.dataset.maintenance]; });
      if (!maintenanceReady) root.querySelector("[data-boundaries]").insertAdjacentHTML("beforeend", "<div class=empty>此设备当前无法执行沙箱维护。</div>");
    }).catch((error) => context.toast(error.message));
    loadRuns();
  } else {
    select.replaceChildren(new Option("连接桌面服务后加载", ""));
    root.querySelector("[data-boundaries]").textContent = "连接桌面服务后检查运行环境。";
  }
}
