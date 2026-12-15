const $ = (selector) => document.querySelector(selector);
const state = { csrf: "", data: null, operation: null, scheduleDraft: null, tripPrefill: null, scheduleFileContent: null };
async function api(path, options = {}) {
  const headers = { ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers };
  if (state.csrf && options.method && options.method !== "GET") headers["X-CSRF-Token"] = state.csrf;
  const response = await fetch(path, { ...options, headers, credentials: "same-origin" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || "请求未能完成");
  return data;
}
function node(tag, text = "", className = "") {
  const item = document.createElement(tag);
  item.textContent = text;
  item.className = className;
  return item;
}
function clock(value) {
  return Number.isInteger(value) ? String(Math.floor(value / 60)).padStart(2, "0") + ":" + String(value % 60).padStart(2, "0") : "--:--";
}
function localDate() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
function setTheme(theme) {
  const selected = theme === "night" ? "night" : "day";
  document.documentElement.dataset.theme = selected;
  const toggle = $("#theme-toggle");
  toggle.setAttribute("aria-pressed", String(selected === "night"));
  toggle.setAttribute("aria-label", selected === "day" ? "切换到夜间暗黑主题" : "切换到日间浅色主题");
  $("#theme-label").textContent = selected === "day" ? "日间浅色" : "夜间暗黑";
  document.querySelector('meta[name="theme-color"]').content = selected === "day" ? "#161616" : "#141517";
  try { localStorage.setItem("campus-workbench-theme", selected); } catch {}
}
function selectView(name) {
  document.body.dataset.mode = name;
  document.querySelectorAll(".view-tab").forEach((button) => button.classList.toggle("active", button.dataset.view === name));
  document.querySelectorAll(".view").forEach((section) => section.classList.toggle("active", section.id === "view-" + name));
}
function renderList(target, rows) {
  target.replaceChildren();
  for (const pair of rows) target.append(node("dt", pair[0]), node("dd", pair[1], "mono"));
}
function drawTopology(svg, topology) {
  const NS = "http://www.w3.org/2000/svg";
  svg.replaceChildren();
  const nodes = new Map(topology.nodes.map((item) => [item.id, item]));
  for (const edge of topology.edges) {
    const from = nodes.get(edge.from), to = nodes.get(edge.to);
    const line = document.createElementNS(NS, "line");
    for (const [name, value] of Object.entries({ x1: from.x, y1: from.y, x2: to.x, y2: to.y })) line.setAttribute(name, value);
    line.setAttribute("class", "topology-edge" + (edge.highlighted ? " highlighted" : "") + (edge.blocked ? " blocked" : ""));
    line.setAttribute("tabindex", "0");
    line.setAttribute("role", "button");
    line.setAttribute("aria-label", edge.from + " 至 " + edge.to + "，" + (edge.blocked ? "临时封闭" : edge.effective_minutes + " 分钟"));
    line.addEventListener("click", () => toggleEdge(edge.from, edge.to));
    line.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggleEdge(edge.from, edge.to); } });
    svg.append(line);
    const label = document.createElementNS(NS, "text");
    label.setAttribute("x", (from.x + to.x) / 2);
    label.setAttribute("y", (from.y + to.y) / 2 - 5);
    label.setAttribute("class", "topology-edge-label");
    label.textContent = edge.blocked ? "封闭" : edge.effective_minutes + "分";
    svg.append(label);
  }
  for (const item of topology.nodes) {
    const group = document.createElementNS(NS, "g");
    group.setAttribute("class", "topology-node kind-" + item.kind + (item.is_start ? " is-start" : "") + (item.is_goal ? " is-goal" : ""));
    const circle = document.createElementNS(NS, "circle");
    circle.setAttribute("cx", item.x);
    circle.setAttribute("cy", item.y);
    circle.setAttribute("r", item.stop_order ? "19" : "14");
    group.append(circle);
    const title = document.createElementNS(NS, "text");
    title.setAttribute("x", item.x);
    title.setAttribute("y", item.y + 31);
    title.textContent = item.id;
    group.append(title);
    if (item.stop_order) {
      const badge = document.createElementNS(NS, "text");
      badge.setAttribute("x", item.x);
      badge.setAttribute("y", item.y + 4);
      badge.setAttribute("class", "stop-order");
      badge.textContent = String(item.stop_order);
      group.append(badge);
    }
    svg.append(group);
  }
}
function renderMobility() {
  const profiles = state.data.mobility_profiles || [];
  const mobility = state.data.mobility || { mode: "walk", blocked_edges: [] };
  document.querySelectorAll(".mobility-mode").forEach((select) => {
    const selected = select.value;
    select.replaceChildren(...profiles.map((profile) => {
      const option = node("option", profile.name);
      option.value = profile.id;
      return option;
    }));
    select.value = profiles.some((profile) => profile.id === selected) ? selected : mobility.mode;
  });
  document.querySelectorAll(".campus-topology").forEach((svg) => drawTopology(svg, state.data.topology));
}
async function updateMobility(mode, blockedEdges) {
  try {
    state.data = await api("/web/api/mobility", { method: "POST", body: JSON.stringify({ mode, blocked_edges: blockedEdges }) });
    render();
  } catch (error) {
    document.querySelectorAll(".mobility-message").forEach((target) => { target.textContent = error.message; });
  }
}
function toggleEdge(from, to) {
  const mobility = state.data.mobility;
  const key = [from, to].sort();
  const blocked = mobility.blocked_edges.filter((pair) => pair.join("\0") !== key.join("\0"));
  if (blocked.length === mobility.blocked_edges.length) blocked.push([from, to]);
  updateMobility(mobility.mode, blocked);
}
function renderInbox(places) {
  const list = $("#inbox-list");
  list.replaceChildren();
  for (const notice of state.data.inbox_notices || []) {
    const row = node("li", "", "inbox-item");
    row.append(node("span", notice.title + " · " + notice.place + (notice.code ? " · 取件码 " + notice.code : "")));
    const remove = node("button", "删除", "secondary");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      try { await api("/web/api/inbox/" + encodeURIComponent(notice.id), { method: "DELETE" }); await refresh(); }
      catch (error) { $("#inbox-message").textContent = error.message; }
    });
    row.append(remove);
    list.append(row);
  }
  if (!list.childElementCount) list.append(node("li", "暂无待办通知", "muted"));
  const count = $("#inbox-count");
  const pendingCount = (state.data.inbox_notices || []).length;
  count.hidden = pendingCount === 0;
  count.textContent = pendingCount ? String(pendingCount).padStart(2, "0") + " 项待办" : "";
  if (state.inboxDraft) {
    const draft = state.inboxDraft;
    $("#inbox-draft-title").value = draft.title;
    $("#inbox-draft-code").value = draft.code;
    $("#inbox-draft-date").value = draft.due_date;
    $("#inbox-draft-time").value = draft.due_time == null ? "" : clock(draft.due_time);
    const select = $("#inbox-draft-place");
    select.replaceChildren(...places.map((place) => { const option = node("option", place); option.value = place; return option; }));
    if (places.includes(draft.place)) select.value = draft.place;
    $("#inbox-review").hidden = false;
  } else $("#inbox-review").hidden = true;
}
function render() {
  const data = state.data;
  if (!data) return;
  $("#auth-view").hidden = true;
  $("#workbench").hidden = false;
  $("#logout").hidden = false;
  $("#campus-name").textContent = data.catalog.name;
  $("#campus-source").textContent = data.catalog.source;
  const active = data.active_trip;
  renderSkillMatrix(data.skills || []);
  renderRecovery(active);
  $("#trip-empty").hidden = Boolean(active);
  $("#arrival").hidden = !active;
  $("#new-trip").hidden = Boolean(active);
  if (active) {
    const snapshot = active.snapshot;
    const stop = active.result?.stops?.[0];
    const task = snapshot.tasks.find((row) => row.id === stop?.id);
    $("#next-stop").textContent = task?.place || snapshot.goal;
    $("#next-detail").textContent = task?.label || active.result?.reason || "当前计划";
    $("#next-pickup").hidden = !task?.code;
    if (task?.code) $("#next-code").textContent = task.code;
    $("#trip-export").hidden = active.result?.status !== "ok";
    if (active.result?.status === "ok") $("#trip-export").href = "/web/api/trips/" + encodeURIComponent(snapshot.trip_id) + "/export.ics";
    $("#arrival-time").textContent = clock(active.route_metrics.estimated_arrival);
    $("#latest-time").textContent = clock(active.route_metrics.latest_arrival);
    $("#slack").textContent = active.route_metrics.adjustable_minutes ?? "—";
    $("#revision-label").textContent = "版本 " + snapshot.revision;
    const timeline = $("#timeline");
    timeline.replaceChildren();
    const taskDetails = new Map([...(data.catalog.tasks || []), ...(data.inbox_notices || [])]
      .map((task) => [task.id, task]));
    const completionTimes = new Map();
    for (const event of data.events || []) {
      if (event.event !== "进度更新") continue;
      for (const id of event.detail?.done || []) completionTimes.set(id, event.detail.now);
    }
    for (const id of snapshot.done || []) {
      const task = taskDetails.get(id);
      if (!task) continue;
      const row = node("li");
      row.dataset.state = "done";
      row.append(node("span", clock(completionTimes.get(id)), "mono"),
        node("span", task.label || task.title),
        node("small", "已完成 · " + task.place), node("span", "已完成", "state-label"));
      timeline.append(row);
    }
    const doneTasks = new Set((data.events || []).flatMap((event) =>
      event.event === "进度更新" ? event.detail?.done || [] : []));
    let pendingTask = active.result?.stops?.[0]?.id;
    let pendingMarked = false;
    for (const segment of active.timeline) {
      const row = node("li");
      const task = snapshot.tasks.find((item) => item.label === segment.title &&
        item.place === segment.place);
      const finished = task ? doneTasks.has(task.id) : false;
      const current = task && !finished && !pendingMarked && task.id === pendingTask;
      if (current) pendingMarked = true;
      row.dataset.state = finished ? "done" : current ? "current" : "upcoming";
      const statusText = finished ? "已完成" : current ? "当前站" : "计划中";
      const status = node("span", statusText, "state-label");
      if (current) status.setAttribute("aria-current", "step");
      row.append(node("span", clock(segment.start), "mono"), node("span", segment.title),
        node("small", segment.minutes + " 分钟 · " + segment.place), status);
      timeline.append(row);
    }
    $("#complete-stop").disabled = snapshot.tasks.length === 0;
    $("#stop-plan").disabled = !active.operation;
    $("#desktop-stop").disabled = !active.operation;
  }
  const details = new Map((data.catalog.edge_metadata || []).map((row) => [row.from + "|" + row.to, row]));
  const edges = $("#edge-rows");
  edges.replaceChildren();
  for (const [from, to, minutes] of data.catalog.edges) {
    const detail = details.get(from + "|" + to) || details.get(to + "|" + from) || {};
    const row = node("tr");
    const mobilityEdge = data.topology.edges.find((edge) =>
      (edge.from === from && edge.to === to) || (edge.from === to && edge.to === from));
    for (const value of [from, to, detail.distance_m ? detail.distance_m + " 米" : "—",
      mobilityEdge?.blocked ? "封闭" : (mobilityEdge?.effective_minutes ?? minutes) + " 分钟", detail.note || "校内步行路段"]) row.append(node("td", value));
    const actionCell = node("td");
    const action = node("button", mobilityEdge?.blocked ? "恢复通行" : "临时封闭", "secondary");
    action.type = "button";
    action.addEventListener("click", () => toggleEdge(from, to));
    actionCell.append(action);
    row.append(actionCell);
    edges.append(row);
  }
  const preset = $("#preset");
  const previous = preset.value;
  preset.replaceChildren(...data.presets.map((item) => {
    const option = node("option", item.name);
    option.value = item.id;
    return option;
  }));
  preset.value = data.catalog.name.includes("清华") ? "real_thu" :
    data.catalog.name.includes("吉林大学") ? "real_jlu_qianwei" : previous || "default_demo";
  const places = [...new Set(data.catalog.edges.flatMap((edge) => edge.slice(0, 2)))];
  renderMobility();
  renderInbox(places);
  for (const id of ["progress-place", "start-place", "goal-place"]) {
    const select = $("#" + id);
    const value = select.value;
    const options = places.map((place) => {
      const option = node("option", place);
      option.value = place;
      return option;
    });
    if (id !== "progress-place") {
      const prompt = node("option", "请选择地点");
      prompt.value = "";
      select.replaceChildren(prompt, ...options);
    } else select.replaceChildren(...options);
    if (places.includes(value)) select.value = value;
    else if (id !== "progress-place" && state.tripPrefill) select.value = "";
    else if (places.length) select.value = places[0];
  }
  const choices = $("#task-choices");
  choices.replaceChildren();
  for (const task of data.catalog.tasks) {
    const label = node("label", "", "task-choice");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = task.id;
    input.checked = ["lunch", "print"].includes(task.id);
    label.append(input, node("span", task.label + " · " + task.place));
    choices.append(label);
  }
  renderScheduleOverview();
  renderLongTasks(places);
  renderPeers(places);
  const diff = data.rework_diff;
  $("#rework-panel").hidden = !diff;
  if (diff) {
    $("#rework-issues").textContent = (diff.issues || []).join("；");
    $("#first-candidate").textContent = JSON.stringify(diff.first_candidate, null, 2);
    $("#final-candidate").textContent = JSON.stringify(diff.final_candidate, null, 2);
  }
  const roles = [["01", "管理层", "行程管家", "受理、委派和交付"],
    ["02", "执行层", "校园信息员", "核对校园事实与当前限制"],
    ["03", "执行层", "路线规划员", "计算课间步行候选"],
    ["04", "审核层", "行程审核员", "审核候选并退回问题"]];
  const workflow = $("#workflow");
  workflow.replaceChildren(...roles.map(([number, tier, role, description]) => {
    const card = node("article", "", "role-card");
    card.dataset.role = tier;
    card.append(node("small", number, "role-number"), node("span", tier, "role-tab"),
      node("h2", role), node("p", description));
    const last = [...(data.events || [])].reverse().find((event) => event.role === role);
    card.append(node("span", last?.event || "等待委派", "status" + (last ? " active" : " waiting")));
    return card;
  }));
  const sandbox = data.sandbox_status;
  renderList($("#sandbox"), [["进程上限", sandbox.job_process_limit + " 个"],
    ["内存上限", sandbox.memory_limit_mib + " MiB"], ["CPU 上限", sandbox.cpu_limit_percent + "%"],
    ["Python Audit Hook", sandbox.python_audit_hook ? "已启用" : "未启用"],
    ["Windows icacls ACL", sandbox.windows_icacls_minimal_acl],
    ["最小环境白名单", (sandbox.minimal_environment_allowlist || []).join(", ")]]);
  renderList($("#costs"), Object.entries(data.cost_ledger.trip).map(([label, value]) => [label, String(value)]));
  const baselines = $("#baselines");
  baselines.replaceChildren();
  for (const [label, rate] of Object.entries(data.cost_ledger.four_baselines || {})) {
    const row = node("div", "", "bar-row");
    const track = document.createElement("progress");
    track.className = "bar-track";
    track.max = 100;
    track.value = Math.round(Math.max(0, Math.min(1, rate || 0)) * 100);
    track.setAttribute("aria-label", label);
    row.append(node("span", label), track, node("span", track.value + "%", "mono"));
    baselines.append(row);
  }
  const events = $("#events");
  events.replaceChildren(...(data.events || []).slice(-50).reverse().map((event) => {
    const row = node("li");
    row.append(node("time", event.at.slice(11, 16)), node("span", event.role), node("span", event.event));
    return row;
  }));
  const evolution = data.evolution_summary;
  $("#evolution").textContent = evolution.status === "available"
    ? `进化版本 ${evolution.active_version} · Holdout ${evolution.holdout_sha256_prefix} · 实验 A ${evolution.experiment_a.decision} · 实验 B ${evolution.experiment_b.decision} · 回滚至 ${evolution.experiment_b.rollback_to}`
    : evolution.note || evolution.status;
}
async function refresh() {
  state.data = await api("/web/api/state");
  render();
}
function renderSkillMatrix(skills) {
  const root = $("#skill-matrix");
  root.replaceChildren();
  for (const skill of skills) {
    const card = node("article", "", "skill-card");
    card.append(node("h3", skill.name));
    card.append(node("p", skill.tier + " · " + skill.role, "skill-tier"));
    card.append(node("p", "工具授权：" + ((skill.tools || []).join("、") || "无")));
    card.append(node("p", skill.guardrail || ""));
    root.append(card);
  }
}
function renderRecovery(active) {
  const root = $("#recovery-prompt");
  root.replaceChildren();
  const option = active?.result?.recovery_options?.[0];
  root.hidden = !option;
  if (!option) return;
  root.append(node("p", option.summary, "recovery-summary"));
  const action = node("button", "切骑行模式重排", "primary");
  action.type = "button";
  action.addEventListener("click", async () => {
    try {
      state.data = await api("/web/api/mobility", { method: "POST", body: JSON.stringify({
        mode: "bike", blocked_edges: state.data.mobility?.blocked_edges || [],
      }) });
      render();
    } catch (error) { $("#phone-message").textContent = error.message; }
  });
  root.append(action);
}
function renderScheduleOverview() {
  if (!state.data || !$("#schedule-window-list")) return;
  const overview = state.data.schedule_overview || {};
  const analysis = overview.analysis || {};
  const diagnosis = overview.diagnosis || {};
  const places = [...new Set(state.data.catalog.edges.flatMap((edge) => edge.slice(0, 2)))];
  const template = $("#schedule-template");
  const oldTemplate = template.value;
  template.replaceChildren(...(state.data.timetable_templates || overview.timetable_templates || []).map((item) => {
    const option = node("option", item.name);
    option.value = item.id;
    return option;
  }));
  if ([...template.options].some((option) => option.value === oldTemplate)) template.value = oldTemplate;
  else if ([...template.options].some((option) => option.value === "jlu_standard")) template.value = "jlu_standard";
  $("#diagnosis-mode").textContent = diagnosis.mode === "llm" ? "大模型诊断" : "规则诊断";
  const diagnosisRoot = $("#schedule-diagnosis");
  const alertsRoot = $("#room-switch-alerts");
  alertsRoot.replaceChildren();
  const alerts = overview.room_switch_alerts || [];
  if (alerts.length) {
    alertsRoot.append(node("h3", "本周 → 下周换教室与线上切换"));
    const alertList = node("ul", "", "diagnosis-list");
    for (const alert of alerts) {
      const current = alert.current_delivery === "online" ? "线上" : [alert.current_place, alert.current_room].filter(Boolean).join(" ");
      const next = alert.next_delivery === "online" ? "线上" : [alert.next_place, alert.next_room].filter(Boolean).join(" ");
      alertList.append(node("li", `${alert.title} · 周${alert.weekday} ${clock(alert.time)}：${current} → ${next}`));
    }
    alertsRoot.append(alertList);
  } else alertsRoot.append(node("p", "本周没有检测到下周教室或线上状态变化。", "muted"));
  diagnosisRoot.replaceChildren();
  diagnosisRoot.append(node("h3", diagnosis.headline || "本周课表体检"));
  diagnosisRoot.append(node("p", diagnosis.summary || "暂无诊断摘要", "diagnosis-summary"));
  const heavy = (diagnosis.heavy_days || []).length ? (diagnosis.heavy_days || []).map((day) => "周" + day).join("、") : "暂无满课高压日";
  diagnosisRoot.append(node("p", "满课高压日：" + heavy));
  const tips = node("ul", "", "diagnosis-list");
  for (const tip of diagnosis.off_peak_tips || []) tips.append(node("li", tip));
  diagnosisRoot.append(tips);
  const anchors = node("div", "", "diagnosis-anchors");
  for (const anchor of diagnosis.study_anchors || []) {
    const range = Array.isArray(anchor.time_range) ? `${clock(anchor.time_range[0])}–${clock(anchor.time_range[1])}` : "";
    anchors.append(node("div", `${anchor.date || "本周"} ${range} · ${anchor.place || ""} · 净余量 ${anchor.minutes ?? "—"} 分钟`, "diagnosis-anchor"));
  }
  if (!anchors.childElementCount) anchors.append(node("p", "暂无主干课后复习锚点。", "muted"));
  diagnosisRoot.append(anchors);
  if (diagnosis.warning) diagnosisRoot.append(node("p", diagnosis.warning, "notice"));

  const recommendations = $("#schedule-recommendation-list");
  recommendations.replaceChildren();
  for (const recommendation of (overview.recommendations || []).slice(0, 8)) {
    const card = node("article", "", "schedule-recommendation");
    const copy = node("div");
    const heading = node("h3", recommendation.label);
    if (recommendation.is_pending) heading.append(node("span", "跨日积压", "pending-badge"));
    copy.append(heading);
    copy.append(node("p", `周${recommendation.weekday} ${clock(recommendation.time_range[0])}–${clock(recommendation.time_range[1])} · ${recommendation.place}`));
    copy.append(node("p", `绕行 +${recommendation.detour_minutes} 分钟 · 办完余量 ${recommendation.net_minutes_after} 分钟`));
    copy.append(node("p", recommendation.reason));
    const action = node("button", "按此建议排程", "secondary");
    action.type = "button";
    action.addEventListener("click", () => openTripForPrefill(recommendation.prefill_trip, recommendation.label));
    card.append(copy, action);
    recommendations.append(card);
  }
  if (!recommendations.childElementCount) recommendations.append(node("p", "暂无可匹配的校园事务或学习微任务。", "schedule-empty"));

  const list = $("#schedule-window-list");
  list.replaceChildren();
  const filter = $("#schedule-weekday").value;
  const windows = (analysis.windows || []).filter((window) => filter === "all" || String(window.weekday) === filter);
  for (const window of windows) {
    const card = node("article", "", "schedule-window");
    card.dataset.tier = window.tier;
    const copy = node("div");
    const title = window.kind === "full_day_free" ? "全天空闲" : `${window.start_time}–${window.end_time} · ${window.tier_label}`;
    copy.append(node("h3", title));
    const placeText = window.kind === "full_day_free" ? "请在排程时选择出发地点和目标地点" : `${window.from_place || "未指定地点"} → ${window.to_place || "未指定地点"}`;
    copy.append(node("p", placeText));
    copy.append(node("p", `跨楼步行 ${window.commute_minutes} 分钟 · 净可用 ${window.net_minutes} 分钟`, "window-net"));
    const taskLabels = (window.feasible_task_ids || []).map((id) => state.data.catalog.tasks.find((task) => task.id === id)?.label).filter(Boolean);
    copy.append(node("p", taskLabels.length ? "可顺路办理：" + taskLabels.join("、") : "当前空窗暂无可直接完成的事项"));
    card.append(copy);
    const action = node("button", window.kind === "full_day_free" ? "选择地点并排程" : "此空窗排程",
                        window.kind === "full_day_free" ? "secondary" : "primary");
    action.type = "button";
    if (window.kind === "full_day_free") action.addEventListener("click", () => {
      openTripForPrefill(window.prefill_trip, "全天空闲");
      $("#start-place").value = "";
      $("#goal-place").value = "";
      $("#draft-message").textContent = "全天空闲没有下一节课地点，请先选择出发地点与目标地点。";
    });
    else action.addEventListener("click", () => openTripForPrefill(window.prefill_trip, "课间空窗"));
    const actions = node("div", "", "window-actions");
    actions.append(action);
    card.append(actions);
    list.append(card);
  }
  if (!list.childElementCount) list.append(node("p", "所选星期没有空窗记录。", "schedule-empty"));

  if (state.scheduleDraft) renderScheduleDraft(places);
}
function renderLongTasks(places) {
  const data = state.data;
  const placeSelect = $("#long-task-place");
  const priorPlace = placeSelect.value;
  placeSelect.replaceChildren(...places.map((place) => {
    const option = node("option", place);
    option.value = place;
    return option;
  }));
  if (places.includes(priorPlace)) placeSelect.value = priorPlace;
  const list = $("#long-task-list");
  list.replaceChildren(node("h3", "待办长任务"));
  for (const task of data.long_tasks || []) {
    const row = node("article", "", "compact-row");
    row.append(node("span", task.title + " · " + task.place + " · " + task.total_minutes +
      " 分钟 · 截止 " + task.due_date));
    const remove = node("button", "删除", "secondary");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      try { await api("/web/api/long-tasks/" + encodeURIComponent(task.id), { method: "DELETE" }); await refresh(); }
      catch (error) { $("#long-task-message").textContent = error.message; }
    });
    row.append(remove);
    list.append(row);
  }
  if (!(data.long_tasks || []).length) list.append(node("p", "暂无待办长任务。", "schedule-empty"));
  const plan = data.long_task_plan || {};
  const target = $("#long-task-plan");
  target.replaceChildren(node("h3", "自动拆块计划"));
  for (const chunk of plan.chunks || []) {
    const row = node("article", "", "schedule-recommendation");
    const copy = node("div");
    copy.append(node("h3", chunk.title + " · 第 " + chunk.chunk_index + "/" + chunk.chunk_total + " 块"));
    copy.append(node("p", chunk.date + " " + chunk.start_time + "–" + chunk.end_time +
      " · " + chunk.place + " · " + chunk.minutes + " 分钟"));
    const action = node("button", "此分块排程", "secondary");
    action.type = "button";
    action.addEventListener("click", () => openTripForPrefill(
      chunk.prefill_trip, chunk.title + "第" + chunk.chunk_index + "块"));
    row.append(copy, action);
    target.append(row);
  }
  for (const gap of plan.unscheduled || []) {
    target.append(node("p", gap.title + " 截止前仍缺 " + gap.unscheduled_minutes +
      " 分钟 · " + gap.reason, "notice"));
  }
  if (!plan.chunks?.length && !plan.unscheduled?.length) target.append(node("p", "暂无拆块计划。", "schedule-empty"));
}
function renderPeers(places) {
  const data = state.data;
  const placeSelect = $("#group-task-place");
  const oldPlace = placeSelect.value;
  placeSelect.replaceChildren(...places.map((place) => {
    const option = node("option", place);
    option.value = place;
    return option;
  }));
  if (places.includes(oldPlace)) placeSelect.value = oldPlace;
  const template = $("#peer-template");
  template.replaceChildren(...(data.timetable_templates || []).map((item) => {
    const option = node("option", item.name);
    option.value = item.id;
    return option;
  }));
  const target = $("#peer-list");
  target.replaceChildren(node("h3", "已保存室友"));
  for (const peer of data.peers || []) {
    const row = node("article", "", "compact-row");
    row.append(node("span", peer.name + " · " + peer.courses.length + " 门课程"));
    const remove = node("button", "删除", "secondary");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      try { await api("/web/api/peers/" + encodeURIComponent(peer.peer_id), { method: "DELETE" }); await refresh(); }
      catch (error) { $("#group-message").textContent = error.message; }
    });
    row.append(remove);
    target.append(row);
  }
  if (!(data.peers || []).length) target.append(node("p", "暂无已保存室友课表。", "schedule-empty"));
}
function renderGroupResults(result) {
  const target = $("#group-results");
  target.replaceChildren();
  const group = result.group_windows;
  const best = group.best;
  target.append(node("h3", "全员共同空窗"));
  if (best) {
    target.append(node("p", "最佳汇合点：" + best.meeting_place + " · " + best.date + " " +
      clock(best.meeting_start) + "–" + clock(best.meeting_end) + " · 全员净聚会 " +
      best.group_net_minutes + " 分钟 · 最远成员往返 " + best.max_member_walk +
      " 分钟 · 全员步行 " + best.total_member_walk + " 分钟"));
    for (const member of best.members) target.append(node("p", member.name + "：" +
      (member.from_place || "空窗前无课") + "步行 " + member.walk_to_meeting + " 分钟到场，随后前往" +
      (member.to_place || "空窗后无课") + "步行 " + member.walk_from_meeting + " 分钟"));
  }
  for (const window of group.windows || []) {
    const row = node("article", "", "compact-row");
    row.append(node("span", window.date + " " + window.start_time + "–" + window.end_time +
      " · " + window.meeting_place + " · 净聚会 " + window.group_net_minutes + " 分钟"));
    target.append(row);
  }
  target.append(node("h3", "顺路代取推荐"));
  for (const helper of result.errand_helpers || []) {
    target.append(node("p", helper.name + " · " + helper.date + " 周" + helper.weekday + " " +
      clock(helper.start) + "–" + clock(helper.end) + " · 绕行 " + helper.detour_minutes +
      " 分钟 · 余量 " + helper.net_minutes_after + " 分钟。" + helper.reason));
  }
  if (!(result.errand_helpers || []).length) target.append(node("p", "该地点暂无可达的室友课间代取路线。"));
  if (!best && !(group.windows || []).length) target.append(node("p", "本周没有达到最短时长的全员共同空窗。"));
}
function renderScheduleDraft(places) {
  const draft = state.scheduleDraft;
  const root = $("#schedule-review");
  const body = $("#schedule-draft-rows");
  const issues = $("#schedule-issues");
  const trustRoot = $("#schedule-trust");
  const trust = draft.trust_check || {};
  trustRoot.replaceChildren(node("strong", trust.trust_level === "high" ? "高可信" : "需人工复核",
    trust.trust_level === "high" ? "trust-badge trust-high" : "trust-badge trust-review"));
  for (const item of trust.action_items || []) trustRoot.append(node("p", item));
  root.hidden = false;
  body.replaceChildren();
  issues.replaceChildren();
  for (const conflict of draft.conflicts || []) {
    issues.append(node("p", `时间冲突：${conflict.first_title || "课程一"} 与 ${conflict.second_title || "课程二"} 在周${conflict.weekdays.join("、周")}重叠 ${conflict.overlap_minutes} 分钟。`));
  }
  for (const place of draft.unmapped_places || []) issues.append(node("p", `未对齐楼栋：${place}。请在课程行中选择对应路网地点。`));
  for (const course of draft.draft_courses || []) {
    const row = node("tr");
    row.append(node("td", course.weekdays.map((day) => "周" + day).join("、")));
    row.append(node("td", `${clock(course.time)}–${clock(course.end_time)}`));
    row.append(node("td", course.title || "未命名课程"));
    const placeCell = node("td");
    const placeSelect = document.createElement("select");
    const prompt = node("option", "选择路网地点");
    prompt.value = "";
    placeSelect.append(prompt, ...places.map((place) => {
      const option = node("option", place);
      option.value = place;
      return option;
    }));
    if (places.includes(course.place)) placeSelect.value = course.place;
    else placeSelect.value = "";
    placeSelect.addEventListener("change", () => {
      course.place = placeSelect.value;
      draft.unmapped_places = draft.draft_courses.map((item) => item.place)
        .filter((place, index, all) => !places.includes(place) && all.indexOf(place) === index);
      renderScheduleDraft(places);
    });
    placeCell.append(placeSelect);
    row.append(placeCell, node("td", ({ all: "每周", odd: "单周", even: "双周" })[course.week_parity] || "每周"));
    body.append(row);
  }
  for (const warning of draft.warnings || []) issues.append(node("p", warning));
  $("#schedule-apply").disabled = !(draft.draft_courses || []).length ||
    (draft.unmapped_places || []).length > 0 || (draft.conflicts || []).length > 0;
}
function openTripForPrefill(prefill, label) {
  state.tripPrefill = { required: prefill.recommended_required || [], optional: prefill.recommended_optional || [] };
  $("#trip-date").value = prefill.date || localDate();
  $("#start-place").value = prefill.start || "";
  $("#goal-place").value = prefill.goal || "";
  $("#start-time").value = clock(prefill.now);
  $("#class-time").value = clock(prefill.class_time);
  $("#buffer").value = prefill.buffer ?? state.data.catalog.default_buffer;
  $("#intent-text").value = label || "";
  const selected = new Set([...state.tripPrefill.required, ...state.tripPrefill.optional]);
  document.querySelectorAll("#task-choices input").forEach((input) => { input.checked = selected.has(input.value); });
  $("#draft-message").textContent = !prefill.start || !prefill.goal
    ? "请先选择出发地点与目标地点，再确认并规划。" : "已根据空窗建议预填，确认事项后开始规划。";
  $("#trip-dialog").showModal();
}
async function pair(code) {
  try {
    const request = await api("/pair/request", { method: "POST", body: JSON.stringify({ code, device_name: "手机浏览器" }) });
    $("#auth-message").textContent = "等待电脑确认";
    const poll = async () => {
      try {
        const status = await api("/pair/status/" + request.request_id);
        if (status.status === "approved") {
          const response = await fetch("/web/session/device", {
            method: "POST", credentials: "same-origin",
            headers: { "Content-Type": "application/json", Authorization: "Bearer " + status.token },
            body: JSON.stringify({ token: status.token }),
          });
          const session = await response.json();
          if (!response.ok) throw new Error(session.detail || "设备配对无效");
          state.csrf = session.csrf_token;
          history.replaceState(null, "", location.pathname + location.search);
          await refresh();
        } else if (status.status === "waiting") window.setTimeout(poll, 800);
        else $("#auth-message").textContent = "配对请求未获批准";
      } catch (error) { $("#auth-message").textContent = error.message; }
    };
    window.setTimeout(poll, 800);
  } catch (error) { $("#auth-message").textContent = error.message; }
}
async function bootstrap() {
  const params = new URLSearchParams(location.hash.slice(1));
  const ticket = params.get("bootstrap");
  const code = params.get("pair");
  if (ticket) {
    try {
      const response = await fetch("/web/session/bootstrap", { method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticket }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail || "桌面引导票据已过期");
      state.csrf = result.csrf_token;
      history.replaceState(null, "", location.pathname + location.search);
      await refresh();
      return;
    } catch (error) { $("#auth-message").textContent = error.message; }
  }
  if (code) { $("#pair-code").value = code; pair(code); }
  if (!ticket && !code) {
    try {
      const result = await api("/web/api/state");
      state.csrf = result.csrf_token || "";
      state.data = result;
      render();
    } catch {}
  }
}
function downloadCalendar(text, filename) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/calendar;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function minutes(id) { const values = $("#" + id).value.split(":").map(Number); return values[0] * 60 + values[1]; }
document.querySelectorAll(".mobility-mode").forEach((select) => select.addEventListener("change", () => {
  updateMobility(select.value, state.data.mobility.blocked_edges);
}));
document.querySelectorAll(".calendar-download").forEach((link) => link.addEventListener("click", async (event) => {
  event.preventDefault();
  try {
    const response = await fetch(link.href, { credentials: "same-origin" });
    if (!response.ok) throw new Error("日历导出未能完成");
    downloadCalendar(await response.text(), "campus-trip.ics");
  } catch (error) { $("#phone-message").textContent = error.message; }
}));
$("#inbox-parse").addEventListener("click", async () => {
  try {
    const result = await api("/web/api/inbox/parse", { method: "POST", body: JSON.stringify({
      text: $("#inbox-text").value, use_llm: $("#inbox-use-llm").checked,
    }) });
    state.inboxDraft = result.draft;
    $("#inbox-message").textContent = [...result.warnings, result.unmapped_place ? "待确认地点：" + result.unmapped_place : "草稿已生成，请核对地点和事项。"].join(" ");
    renderInbox([...new Set(state.data.catalog.edges.flatMap((edge) => edge.slice(0, 2)))]);
  } catch (error) { $("#inbox-message").textContent = error.message; }
});
$("#inbox-review").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.inboxDraft) return;
  try {
    const time = $("#inbox-draft-time").value;
    const dueTime = time ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)) : null;
    await api("/web/api/inbox/apply", { method: "POST", body: JSON.stringify({
      ...state.inboxDraft, title: $("#inbox-draft-title").value,
      place: $("#inbox-draft-place").value, code: $("#inbox-draft-code").value,
      due_date: $("#inbox-draft-date").value, due_time: dueTime,
    }) });
    state.inboxDraft = null;
    $("#inbox-text").value = "";
    $("#inbox-message").textContent = "通知已加入课间待办。";
    await refresh();
  } catch (error) { $("#inbox-message").textContent = error.message; }
});
async function progress(queue, complete) {
  const active = state.data?.active_trip;
  if (!active) return;
  const nextId = active.result?.stops?.[0]?.id;
  const task = active.snapshot.tasks.find((item) => item.id === nextId) || active.snapshot.tasks[0];
  try {
    await api("/web/api/trips/" + active.snapshot.trip_id + "/progress", {
      method: "POST", body: JSON.stringify({ expected_revision: active.snapshot.revision,
        place: $("#progress-place").value, now: minutes("progress-time"),
        done: complete && task ? [task.id] : [],
        queues: queue && task ? { [task.id]: task.queue + queue } : {} }),
    });
    $("#phone-message").textContent = "已更新并重新规划";
    await refresh();
  } catch (error) { $("#phone-message").textContent = error.message; }
}
async function replan(fault = null) {
  const active = state.data?.active_trip;
  if (!active) return;
  try {
    const result = await api("/web/api/trips/" + active.snapshot.trip_id + "/replan", {
      method: "POST", body: JSON.stringify({ expected_revision: active.snapshot.revision,
        mode: $("#planning-mode").value, fault }),
    });
    state.operation = result;
    $("#stop-plan").disabled = $("#desktop-stop").disabled = false;
    const poll = async () => {
      if (!state.operation) return;
      const current = await api("/web/api/operations/" + state.operation.operation_id);
      if (current.status === "running") { window.setTimeout(poll, 700); return; }
      state.operation = null;
      await refresh();
    };
    window.setTimeout(poll, 700);
  } catch (error) { $("#phone-message").textContent = error.message; }
}
async function cancel() {
  const active = state.data?.active_trip;
  if (active) await api("/web/api/trips/" + active.snapshot.trip_id + "/cancel", { method: "POST" });
  state.operation = null;
  await refresh();
}
$("#pair-form").addEventListener("submit", (event) => { event.preventDefault(); pair($("#pair-code").value.trim()); });
document.querySelectorAll(".view-tab").forEach((button) => button.addEventListener("click", () => selectView(button.dataset.view)));
selectView("phone");
try { setTheme(localStorage.getItem("campus-workbench-theme") || "day"); }
catch { setTheme("day"); }
$("#theme-toggle").addEventListener("click", () =>
  setTheme(document.documentElement.dataset.theme === "night" ? "day" : "night"));
$("#close-trip-dialog").addEventListener("click", () => $("#trip-dialog").close());
$("#trip-dialog").addEventListener("click", (event) => {
  if (event.target === $("#trip-dialog")) $("#trip-dialog").close();
});
$("#new-trip").addEventListener("click", () => {
  state.tripPrefill = null;
  $("#trip-date").value = localDate();
  $("#draft-message").textContent = "";
  $("#trip-dialog").showModal();
});
$("#trip-form").addEventListener("submit", (event) => event.preventDefault());
$("#interpret-intent").addEventListener("click", async () => {
  try {
    const draft = await api("/web/api/intent", { method: "POST", body: JSON.stringify({ text: $("#intent-text").value }) });
    const selected = new Set([...draft.required, ...draft.optional]);
    document.querySelectorAll("#task-choices input").forEach((input) => { input.checked = selected.has(input.value); });
    $("#draft-message").textContent = "待办草稿已生成，请确认后开始规划";
  } catch (error) { $("#draft-message").textContent = error.message; }
});
$("#create-trip").addEventListener("click", async () => {
  const selected = [...document.querySelectorAll("#task-choices input:checked")].map((input) => input.value);
  if (!$("#start-place").value || !$("#goal-place").value) {
    $("#draft-message").textContent = "请先选择出发地点与目标地点。";
    return;
  }
  let required;
  let optional;
  if (state.tripPrefill) {
    const requiredSet = new Set(state.tripPrefill.required);
    const optionalSet = new Set(state.tripPrefill.optional);
    required = selected.filter((id) => requiredSet.has(id));
    optional = selected.filter((id) => optionalSet.has(id) || !requiredSet.has(id));
  } else {
    optional = selected.filter((id) => id === "parcel");
    required = selected.filter((id) => !optional.includes(id));
  }
  try {
    await api("/web/api/trips", { method: "POST", body: JSON.stringify({
      date: $("#trip-date").value || localDate(), start: $("#start-place").value,
      now: minutes("start-time"), goal: $("#goal-place").value, class_time: minutes("class-time"),
      buffer: Number($("#buffer").value), required, optional }),
    });
    state.tripPrefill = null;
    $("#trip-dialog").close();
    await refresh();
    selectView("phone");
  } catch (error) { $("#draft-message").textContent = error.message; }
});
$("#schedule-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  const extension = file.name.toLowerCase().split(".").pop();
  if (["csv", "ics", "json", "xlsx"].includes(extension)) $("#schedule-format").value = extension;
  else $("#schedule-format").value = "text";
  if (extension === "xlsx") {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error("文件读取失败"));
      reader.readAsDataURL(file);
    });
    state.scheduleFileContent = String(dataUrl).split(",", 2)[1];
    $("#schedule-content").value = "";
  } else {
    state.scheduleFileContent = null;
    $("#schedule-content").value = await file.text();
  }
  invalidateScheduleDraft();
});
function invalidateScheduleDraft() {
  if (!state.scheduleDraft) return;
  state.scheduleDraft = null;
  $("#schedule-review").hidden = true;
  $("#schedule-apply").disabled = true;
  $("#schedule-import-message").textContent = "导入内容或解析选项已变化，请重新解析草稿。";
}
for (const id of ["schedule-content", "schedule-format", "schedule-template", "schedule-use-llm", "schedule-term-start"]) {
  $("#" + id).addEventListener(id === "schedule-content" ? "input" : "change", () => {
    if (id === "schedule-content") state.scheduleFileContent = null;
    invalidateScheduleDraft();
  });
}
$("#schedule-parse").addEventListener("click", async () => {
  try {
    state.scheduleDraft = await api("/web/api/schedule/parse", { method: "POST", body: JSON.stringify({
      content: state.scheduleFileContent || $("#schedule-content").value, fmt: $("#schedule-format").value,
      template_id: $("#schedule-template").value,
      term_start: $("#schedule-term-start").value || null,
      use_llm: $("#schedule-use-llm").checked,
    }) });
    $("#schedule-import-message").textContent = `识别到 ${state.scheduleDraft.draft_courses.length} 门课程，请核对草稿后确认。`;
    renderScheduleDraft([...new Set(state.data.catalog.edges.flatMap((edge) => edge.slice(0, 2)))]);
  } catch (error) { $("#schedule-import-message").textContent = error.message; }
});
$("#schedule-apply").addEventListener("click", async () => {
  if (!state.scheduleDraft || $("#schedule-apply").disabled) return;
  try {
    const result = await api("/web/api/schedule/apply", { method: "POST", body: JSON.stringify({
      courses: state.scheduleDraft.draft_courses,
      expected_revision: state.data.campus_revision,
    }) });
    state.data.catalog = result.catalog;
    state.data.campus_revision = result.campus_revision;
    state.data.schedule_overview = result.schedule_overview;
    state.data.timetable_templates = result.timetable_templates;
    state.scheduleDraft = null;
    $("#schedule-review").hidden = true;
    $("#schedule-import-message").textContent = "课表已确认写入并完成全周分析。";
    render();
  } catch (error) { $("#schedule-import-message").textContent = error.message; }
});
$("#schedule-refresh").addEventListener("click", async () => {
  try {
    const overview = await api("/web/api/schedule/analysis");
    state.data.schedule_overview = overview;
    renderScheduleOverview();
  } catch (error) { $("#schedule-import-message").textContent = error.message; }
});
$("#schedule-deep-analysis").addEventListener("click", async () => {
  try {
    const overview = await api("/web/api/schedule/analysis?use_llm=1");
    state.data.schedule_overview = overview;
    renderScheduleOverview();
  } catch (error) { $("#schedule-diagnosis").append(node("p", error.message, "notice")); }
});
$("#schedule-weekday").addEventListener("change", renderScheduleOverview);
$("#long-task-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await api("/web/api/long-tasks", { method: "POST", body: JSON.stringify({
      title: $("#long-task-title").value, place: $("#long-task-place").value,
      total_minutes: Number($("#long-task-minutes").value),
      chunk_min: Number($("#long-task-min").value), chunk_max: Number($("#long-task-max").value),
      due_date: $("#long-task-due").value,
    }) });
    $("#long-task-form").reset();
    $("#long-task-due").value = localDate();
    $("#long-task-message").textContent = "长任务已加入本周拆块计划。";
    await refresh();
  } catch (error) { $("#long-task-message").textContent = error.message; }
});
$("#long-task-due").value = localDate();
$("#long-task-export").addEventListener("click", async () => {
  try {
    const response = await fetch("/web/api/calendar/export.ics", {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(state.csrf ? { "X-CSRF-Token": state.csrf } : {}) },
      body: JSON.stringify({ blocks: state.data.long_task_plan.chunks }),
    });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || "日历导出失败");
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = "campus-study-plan.ics";
    link.click();
    URL.revokeObjectURL(url);
  } catch (error) { $("#long-task-message").textContent = error.message; }
});
$("#peer-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const result = await api("/web/api/peers", { method: "POST", body: JSON.stringify({
      name: $("#peer-name").value, raw_text: $("#peer-schedule").value,
      template_id: $("#peer-template").value,
    }) });
    $("#peer-schedule").value = "";
    $("#peer-name").value = "";
    $("#group-message").textContent = result.peer.name + "的课表已保存。";
    await refresh();
  } catch (error) { $("#group-message").textContent = error.message; }
});
$("#group-analyze").addEventListener("click", async () => {
  try {
    const result = await api("/web/api/group/analyze", { method: "POST", body: JSON.stringify({
      purpose: $("#group-purpose").value, task_place: $("#group-task-place").value,
    }) });
    renderGroupResults(result);
    $("#group-message").textContent = "已根据当前课表与动态路网完成协同分析。";
  } catch (error) { $("#group-message").textContent = error.message; }
});
$("#complete-stop").addEventListener("click", () => progress(0, true));
document.querySelectorAll("[data-queue]").forEach((button) => button.addEventListener("click", () => progress(Number(button.dataset.queue), false)));
$("#replan").addEventListener("click", () => replan());
$("#fault-drill").addEventListener("click", () => replan("omit_queue"));
$("#stop-plan").addEventListener("click", cancel);
$("#desktop-stop").addEventListener("click", cancel);
$("#logout").addEventListener("click", async () => {
  await api("/web/api/logout", { method: "POST" });
  state.csrf = "";
  state.data = null;
  $("#workbench").hidden = true;
  $("#auth-view").hidden = false;
  $("#logout").hidden = true;
});
$("#preset").addEventListener("change", async () => {
  try {
    const result = await api("/web/api/campus/preset", { method: "POST", body: JSON.stringify({
      preset_id: $("#preset").value, expected_revision: state.data?.campus_revision ?? 0 }) });
    state.data.catalog = result.catalog;
    if (typeof result.campus_revision === "number") state.data.campus_revision = result.campus_revision;
    state.data.schedule_overview = await api("/web/api/schedule/analysis");
    $("#campus-message").textContent = "已切换校园预设并备份原配置";
    render();
  } catch (error) { $("#campus-message").textContent = error.message; }
});
$("#import-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (file) {
    $("#import-format").value = file.name.toLowerCase().endsWith(".json") ? "json" : "csv";
    $("#import-content").value = await file.text();
  }
});
$("#import-campus").addEventListener("click", async () => {
  try {
    const result = await api("/web/api/campus/import", { method: "POST",
      body: JSON.stringify({ fmt: $("#import-format").value, content: $("#import-content").value,
        expected_revision: state.data?.campus_revision ?? 0 }) });
    state.data.catalog = result.catalog;
    if (typeof result.campus_revision === "number") state.data.campus_revision = result.campus_revision;
    state.data.presets = result.presets;
    state.data.schedule_overview = await api("/web/api/schedule/analysis");
    $("#campus-message").textContent = "已校验导入并原子更新校园路网";
    render();
  } catch (error) { $("#campus-message").textContent = error.message; }
});
api("/web/api/state").then((result) => {
  state.csrf = result.csrf_token || "";
  state.data = result;
  render();
}).catch(bootstrap);
