import { label } from "../labels.js";
import { isConnected, createRun, patchRun, run, sync } from "../api.js";
import { renderHorizonMatrix } from "./horizon_matrix.js";
import { renderEvolution } from "./evolution.js";

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[character]));

function localCalendarDate(offset = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function mergeRunResponse(response, previous = null) {
  const next = response?.run && typeof response.run === "object" ? response.run : response;
  return {
    ...(previous || {}), ...(next || {}),
    ...(response?.proposalReceipts ? { proposalReceipts: response.proposalReceipts } : {}),
    ...(response?.summary !== undefined ? { summary: response.summary } : {}),
  };
}

export function renderHorizonSimulation(root, context) {
  root.innerHTML = `<div class="view"><div class="view-header"><div><div class="eyebrow">02 七日推演</div><h1>未来七日情景推演</h1></div><span class="tag" data-horizon-status>就绪</span></div><section class="panel stack"><div class="field"><label for="command-text">一句话安排任务</label><textarea id="command-text" data-command placeholder="周三前交高数作业60分，本周安排3次跑步每次45分挑晚上"></textarea></div><div class="grid-4"><div class="field"><label>周期任务与习惯</label><select data-cycle-event multiple size="3"><option>正在加载周期任务…</option></select></div><div class="field"><label>星期（1 代表周一，7 代表周日）</label><input data-cycle-weekdays value="1,3,5"></div><div class="field"><label>每周次数</label><input data-cycle-times value="3" type="number" min="1" max="7"></div><div class="field"><label>时段偏好</label><select data-cycle-pref><option value="evening">晚间</option><option value="daytime">白天</option></select></div></div><div class="toolbar"><button class="signal-button" data-run-horizon>开始推演</button><button data-confirm-handoff disabled>已完成人工复核</button><button data-confirm-horizon disabled>确认第二轮方案</button></div><div class="grid-4"><label class="knob">降雪 <input type="checkbox" data-knob="snow"></label><label class="knob">排队激增 <input type="checkbox" data-knob="queueSurge"></label><label class="knob">临时会议 <input type="checkbox" data-knob="adHocMeeting"></label><label class="knob">耗时增幅 <input type="range" min="0" max="200" value="0" data-knob="durationInflation"></label></div></section><section class="panel"><div class="panel-title"><h2>日程压力分布</h2><span data-run-id>尚未推演</span></div><div class="timeline-legend"><span>第一轮 / 基线</span><span>第二轮 / 情景</span></div><div class="empty" data-timeline-empty>开始推演后，可按小时查看七天的日程。</div><div class="timeline-horizon is-hidden" data-timeline></div><div class="status-line" data-selected-day>选择日期查看当天的日程压力。</div></section><div class="grid-3"><section class="panel"><h2>第一轮方案</h2><div data-round1 class="empty">等待推演。</div></section><section class="panel"><h2>第二轮方案</h2><div data-round2 class="empty">等待推演。</div></section><section class="panel"><h2>新增事件草案</h2><div data-new-events class="empty">暂无草案。</div></section></div><section class="panel"><div class="panel-title"><h2>小组匿名约时</h2><button data-group-add>添加成员</button></div><div class="grid-3"><div class="field"><label>匿名成员编号</label><input data-member-key placeholder="成员甲"></div><div class="field"><label>当前位置编号</label><input data-member-node placeholder="请输入节点编号"></div><div class="field"><label>忙碌时段（JSON 数组）</label><input data-member-busy value="[]"></div></div><div class="toolbar"><button data-group-run class="signal-button">查找共同空档</button><button data-group-confirm disabled>确认小组预约</button></div><div class="status-line" data-group-members>尚未添加成员。</div><div class="status-line" data-group-result></div></section><div class="grid-3"><section class="panel"><h2>人工处理</h2><div data-handoff class="empty">暂无待处理事项。</div></section></div></div>`;

  let currentRun = null;
  let groupRun = null;
  const members = [];
  let selectedDay = 0;
  const show = (selector, value) => {
    const node = root.querySelector(selector);
    node.innerHTML = value || "<div class=empty>暂无</div>";
  };
  const loadCycleEvents = async () => {
    try {
      const snapshot = await sync();
      const campusId = document.querySelector("[data-campus]")?.value || "default";
      const events = (snapshot.entities || []).filter((item) => item.entityType === "unified_event"
        && item.campusId === campusId && !item.deleted && !item.payload?.completed
        && ["cycle", "habit"].includes(item.payload?.category));
      const select = root.querySelector("[data-cycle-event]");
      select.replaceChildren(...events.map((item) => {
        const option = document.createElement("option");
        option.value = item.payload.id; option.textContent = `${item.payload.title} / ${label(item.payload.category)}`;
        return option;
      }));
      if (!events.length) select.add(new Option("暂无周期任务或习惯", ""));
    } catch (error) { context.toast(error.message); }
  };
  const showDay = (index) => {
    selectedDay = index;
    root.querySelectorAll("[data-day-index]").forEach((button) => { button.dataset.active = Number(button.dataset.dayIndex) === index; });
    const day = currentRun?.result?.days?.[index];
    const baseline = currentRun?.result?.baseline?.days?.[index];
    root.querySelector("[data-selected-day]").textContent = day
      ? `${day.date} / 基线最长空档 ${baseline?.max_window_minutes ?? 0} 分钟 / 推演可用 ${day.availableMinutes} 分钟 / 峰值压力 ${day.peakPressure} / 候选时段 ${day.windows?.length || 0} 个`
      : "选择日期查看当天的日程压力。";
  };
  const drawTimeline = (result) => {
    const timeline = root.querySelector("[data-timeline]");
    timeline.replaceChildren();
    timeline.classList.remove("is-hidden");
    root.querySelector("[data-timeline-empty]").classList.add("is-hidden");
    const hours = Array.from({ length: 12 }, (_, index) => index + 8);
    const addCell = (text, className, title) => {
      const cell = document.createElement("div"); cell.className = className; cell.textContent = text;
      if (title) cell.title = title;
      timeline.append(cell);
    };
    addCell("日期", "hour-head");
    hours.forEach((hour) => addCell(`${String(hour).padStart(2, "0")}:00`, "hour-head"));
    result.days?.forEach((day, index) => {
      const dayButton = document.createElement("button"); dayButton.className = "day-label";
      dayButton.textContent = day.date; dayButton.addEventListener("click", () => showDay(index));
      timeline.append(dayButton);
      hours.forEach((hour) => {
        const minute = hour * 60;
        const first = (result.round1 || []).some((item) => item.block.date === day.date && item.block.startMin < minute + 60 && item.block.endMin > minute);
        const second = (result.round2 || []).some((item) => item.block.date === day.date && item.block.startMin < minute + 60 && item.block.endMin > minute);
        const cell = document.createElement("div");
        cell.className = `hour-cell${first ? " is-baseline" : ""}${second ? " is-scenario" : ""}`;
        cell.title = `${day.date} ${String(hour).padStart(2, "0")}:00 / 基线${first ? "占用" : "空闲"} / 推演${second ? "占用" : "空闲"}`;
        timeline.append(cell);
      });
    });
  };
  const displayResult = () => {
    const result = currentRun?.result || {};
    show("[data-round1]", (result.round1 || []).map((item) => `<div>${escapeHtml(item.eventId)} / ${escapeHtml(item.block.date)} / ${item.block.startMin} / ${escapeHtml(label(item.changeType || "added"))}</div>`).join(""));
    show("[data-round2]", (result.round2 || []).map((item) => `<div>${escapeHtml(item.eventId)} / ${escapeHtml(item.block.date)} / ${item.block.startMin} / ${escapeHtml(label(item.changeType || "added"))}</div>`).join(""));
    show("[data-new-events]", (result.newEvents || []).map((item) => `<div>${escapeHtml(item.orderRank)} / ${escapeHtml(item.title)} / ${escapeHtml(label(item.category))} / ${item.durationMin} 分钟 / ${escapeHtml(item.deadlineText)}</div>`).join(""));
    show("[data-handoff]", (result.handoffOptions || []).map((item) => `<div>${escapeHtml(item.eventId)} / ${escapeHtml(label(item.reasonCode))}</div>`).join(""));
    drawTimeline(result);
    root.querySelector("[data-confirm-handoff]").disabled = currentRun?.status !== "awaiting_handoff";
    root.querySelector("[data-confirm-horizon]").disabled = currentRun?.status !== "awaiting_confirm";
    const receiptCount = Array.isArray(currentRun?.proposalReceipts) ? currentRun.proposalReceipts.length : 0;
    const summary = currentRun?.summary || result.summary;
    root.querySelector("[data-horizon-status]").textContent = `${label(currentRun?.status || "ready")}${receiptCount ? ` · 提案回执 ${receiptCount} 条` : ""}${summary ? ` · ${summary}` : ""}`;
    showDay(selectedDay);
  };

  root.querySelectorAll("[data-day-index]").forEach((button) => button.addEventListener("click", () => showDay(Number(button.dataset.dayIndex))));
  root.querySelector("[data-run-horizon]").addEventListener("click", async () => {
    try {
      const startDate = localCalendarDate();
      const endDate = localCalendarDate(6);
      const knobs = {};
      root.querySelectorAll("[data-knob]").forEach((input) => {
        knobs[input.dataset.knob] = input.type === "checkbox" ? input.checked : Number(input.value) / 100;
      });
      if (knobs.adHocMeeting) knobs.adHocMeeting = { date: startDate, startMin: 900, endMin: 960 };
      else delete knobs.adHocMeeting;
      const selectedEvents = [...root.querySelector("[data-cycle-event]").selectedOptions].map((option) => option.value).filter(Boolean);
      const weekdays = root.querySelector("[data-cycle-weekdays]").value.split(",").map((value) => Number(value.trim())).filter((value) => Number.isInteger(value));
      const timesPerWeek = Number(root.querySelector("[data-cycle-times]").value);
      const timePref = root.querySelector("[data-cycle-pref]").value;
      const cycleBatch = selectedEvents.map((eventId) => ({ eventId, range: { from: startDate, to: endDate }, weekdays, timesPerWeek, timePref, anchorSameTime: true }));
      const campusId = document.querySelector("[data-campus]")?.value || "default";
      const response = await createRun("weekly_whatif", campusId, {
        startDate, commandText: root.querySelector("[data-command]").value, cycleBatch,
        counterfactual: knobs,
      });
      currentRun = mergeRunResponse(response);
      root.querySelector("[data-run-id]").textContent = currentRun.id;
      for (let index = 0; index < 60 && !["awaiting_confirm", "awaiting_handoff", "failed"].includes(currentRun.status); index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        currentRun = mergeRunResponse(await run(currentRun.id), currentRun);
      }
      displayResult();
    } catch (error) { context.toast(error.message); }
  });
  root.querySelector("[data-confirm-handoff]").addEventListener("click", async () => {
    if (currentRun?.status !== "awaiting_handoff") return;
    try {
      currentRun = mergeRunResponse(await patchRun(currentRun.id, { expectedRevision: currentRun.revision, action: "handoff_resolve" }), currentRun);
      for (let index = 0; index < 30 && currentRun.status === "running"; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 80)); currentRun = mergeRunResponse(await run(currentRun.id), currentRun);
      }
      displayResult();
    } catch (error) { context.toast(error.message); }
  });
  root.querySelector("[data-confirm-horizon]").addEventListener("click", async () => {
    if (currentRun?.status !== "awaiting_confirm") return;
    try {
      const proposalIds = (currentRun.result.round2 || []).map((item) => item.proposalId);
      currentRun = mergeRunResponse(await patchRun(currentRun.id, { expectedRevision: currentRun.revision,
        action: "confirm", round: "round2", proposalIds }), currentRun);
      displayResult();
    } catch (error) { context.toast(error.message); }
  });
  root.querySelector("[data-group-add]").addEventListener("click", () => {
    const memberKey = root.querySelector("[data-member-key]").value.trim();
    const nodeId = root.querySelector("[data-member-node]").value.trim();
    if (!memberKey || !nodeId) return context.toast("请填写成员编号和位置编号。");
    try {
      const busyRanges = JSON.parse(root.querySelector("[data-member-busy]").value || "[]");
      if (!Array.isArray(busyRanges)) throw new Error("忙碌时段必须是 JSON 数组。");
      members.push({ memberKey, nodeId, busyRanges });
      root.querySelector("[data-group-members]").textContent = members.map((item) => `${item.memberKey} / ${item.nodeId} / ${item.busyRanges.length} 个忙碌时段`).join(" · ");
      root.querySelector("[data-member-key]").value = "";
      root.querySelector("[data-member-node]").value = "";
    } catch { context.toast("请按 JSON 数组格式填写忙碌时段。"); }
  });
  root.querySelector("[data-group-run]").addEventListener("click", async () => {
    if (members.length < 2) return context.toast("请至少添加两名匿名成员。");
    try {
      const campusId = document.querySelector("[data-campus]")?.value || "default";
      const response = await createRun("group_collab", campusId, { members, referenceDate: localCalendarDate(), minMinutes: 30 });
      groupRun = mergeRunResponse(response);
      for (let index = 0; index < 60 && ["queued", "running"].includes(groupRun.status); index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 80)); groupRun = mergeRunResponse(await run(groupRun.id), groupRun);
      }
      const windows = groupRun.result?.windows || [];
      root.querySelector("[data-group-result]").textContent = windows.slice(0, 12).map((item) => `${item.date} / ${item.start}–${item.end} / ${item.memberCount} 人`).join(" · ") || `暂无共同空档 · ${label(groupRun.status)}`;
      root.querySelector("[data-group-confirm]").disabled = groupRun.status !== "awaiting_confirm" || !groupRun.result?.proposal?.proposalId;
    } catch (error) { context.toast(error.message); }
  });
  root.querySelector("[data-group-confirm]").addEventListener("click", async () => {
    if (groupRun?.status !== "awaiting_confirm") return;
    try {
      groupRun = mergeRunResponse(await patchRun(groupRun.id, { expectedRevision: groupRun.revision, action: "confirm",
        proposalIds: [groupRun.result.proposal.proposalId] }), groupRun);
      root.querySelector("[data-group-confirm]").disabled = true;
      root.querySelector("[data-group-result]").textContent = `小组预约${label(groupRun.status)}`;
    } catch (error) { context.toast(error.message); }
  });
  if (isConnected()) loadCycleEvents();
  else root.querySelector("[data-cycle-event]").replaceChildren(new Option("请先连接桌面服务", ""));
  return { refresh: () => { if (isConnected()) void loadCycleEvents(); } };
}

export function renderHorizon(root, context) {
  root.className = "view horizon-workspace";
  root.innerHTML = `<div data-horizon-matrix></div><details class="simulation-drawer"><summary><span class="eyebrow">// SCENARIO SIMULATION</span><strong>周度情景推演与小组协作</strong></summary><div class="simulation-host" data-horizon-simulation></div></details><details class="simulation-drawer"><summary><span class="eyebrow">// SHADOW POLICY</span><strong>影子策略评估</strong></summary><div class="simulation-host" data-evolution></div></details>`;
  const disposeMatrix = renderHorizonMatrix(root.querySelector("[data-horizon-matrix]"), context);
  const simulationHandle = renderHorizonSimulation(root.querySelector("[data-horizon-simulation]"), context);
  renderEvolution(root.querySelector("[data-evolution]"), context);
  let disposed = false;
  let pendingSyncRefresh = false;
  const isEditingInside = () => {
    const active = document.activeElement;
    return Boolean(active && root.contains(active) && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName));
  };
  const refreshLive = () => {
    if (disposed || !isConnected()) return;
    disposeMatrix?.refresh?.();
    simulationHandle?.refresh?.();
  };
  const onV2Sync = () => {
    if (disposed || !isConnected()) return;
    if (isEditingInside()) {
      pendingSyncRefresh = true;
      return;
    }
    pendingSyncRefresh = false;
    refreshLive();
  };
  const onFocusOut = () => {
    window.setTimeout(() => {
      if (disposed || !pendingSyncRefresh || isEditingInside()) return;
      pendingSyncRefresh = false;
      refreshLive();
    }, 0);
  };
  window.addEventListener("slotgrid:v2-sync", onV2Sync);
  root.addEventListener("focusout", onFocusOut);
  return () => {
    disposed = true;
    window.removeEventListener("slotgrid:v2-sync", onV2Sync);
    root.removeEventListener("focusout", onFocusOut);
    disposeMatrix?.();
  };
}
