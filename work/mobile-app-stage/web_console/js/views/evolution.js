import { label, metrics } from "../labels.js";
import { createRun, patchRun, run } from "../api.js";

export function renderEvolution(root, context) {
  root.innerHTML = `<div class="view"><div class="view-header"><div><div class="eyebrow">03 影子进化</div><h1>影子策略实验室</h1></div><div class="toolbar"><button class="signal-button" data-run-shadow>开始影子评估</button><button data-promote disabled>发布候选策略</button><button data-rollback>回滚至上一稳定版</button></div></div><div class="panel"><div class="grid-3"><div class="field"><label>排队预警余量（分钟）</label><input data-queue-margin type="number" min="0" max="120" value="0"></div><div class="field"><label>强制增加排队时间（分钟）</label><input data-queue-inflation type="number" min="0" max="120" value="0"></div><div class="field"><label>候选版本</label><input data-version value="v2.6.1-console"></div></div></div><div class="grid-3"><section class="panel"><h2>固定样本集</h2><div data-stable class="evidence">等待评估</div></section><section class="panel"><h2>冻结留出集</h2><div data-candidate class="evidence">等待评估</div></section><section class="panel"><h2>完整性与发布门槛</h2><div data-integrity class="evidence">等待校验冻结留出集哈希</div></section></div><section class="panel"><div class="step-strip"><button data-stage="evaluate" data-active=true>评估</button><button data-stage="promote">发布</button><button data-stage="mobile">手机端应用</button></div><div data-shadow-status class="status-line">暂无进行中的影子评估。</div></section></div>`;

  let currentRun = null;
  const status = root.querySelector("[data-shadow-status]");
  const showResult = () => {
    const result = currentRun?.result || {};
    root.querySelector("[data-stable]").textContent = metrics(result.fixedMetrics);
    root.querySelector("[data-candidate]").textContent = metrics(result.holdoutMetrics);
    const checks = (result.checks || []).map((item) => `${label(item.status)} / ${label(item.name)} / 实测 ${item.measured} / 阈值 ${item.threshold}`).join("\n");
    root.querySelector("[data-integrity]").textContent = `${result.integrityHashVerified ? "校验通过" : "校验未通过"}\n${result.integrityHash || "等待哈希"}\n${checks}`;
    status.textContent = `${label(currentRun?.status || "ready")} / ${label(result.decision) || "等待评估"}`;
    root.querySelector("[data-promote]").disabled = currentRun?.status !== "awaiting_confirm"
      || !(result.checks || []).every((item) => item.status === "pass");
  };
  const waitForDecision = async (runId) => {
    for (let index = 0; index < 60; index += 1) {
      currentRun = (await run(runId)).run;
      if (!["queued", "running"].includes(currentRun.status)) return currentRun;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    throw new Error("评估仍在进行，可前往黑匣基准查看进度。");
  };

  root.querySelector("[data-run-shadow]").addEventListener("click", async () => {
    try {
      const created = await createRun("shadow_evolution", document.querySelector("[data-campus]")?.value || "default", {
        candidate: { version: root.querySelector("[data-version]").value.trim() || "v2.6.1-console",
          queueWarningMarginMin: Number(root.querySelector("[data-queue-margin]").value),
          mandatoryQueueInflationMin: Number(root.querySelector("[data-queue-inflation]").value) },
      });
      currentRun = await waitForDecision(created.run.id);
      showResult();
    } catch (error) { context.toast(error.message); }
  });
  root.querySelector("[data-promote]").addEventListener("click", async () => {
    if (currentRun?.status !== "awaiting_confirm") return;
    try {
      currentRun = (await patchRun(currentRun.id, { expectedRevision: currentRun.revision, action: "confirm" })).run;
      showResult();
    } catch (error) { context.toast(error.message); }
  });
  root.querySelector("[data-rollback]").addEventListener("click", async () => {
    try {
      const created = await createRun("shadow_evolution", document.querySelector("[data-campus]")?.value || "default", {});
      currentRun = await waitForDecision(created.run.id);
      if (currentRun.status !== "awaiting_confirm") throw new Error("请先完成影子评估，并确认存在可回滚的稳定版本。");
      currentRun = (await patchRun(currentRun.id, { expectedRevision: currentRun.revision, action: "rollback" })).run;
      showResult();
    } catch (error) { context.toast(error.message); }
  });
}
