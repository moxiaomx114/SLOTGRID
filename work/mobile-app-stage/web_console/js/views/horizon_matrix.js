import { createHabitRule, deleteHabitRule as removeHabitRule,
  horizonMatrix, habitInstances, habitRules, isConnected, planBatches, rollHabitRules, sync, undoPlanBatch,
  updateHabitInstance, patchHabitRule, pushSync } from "../api.js";

const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const KIND_NAMES = { weekly_whatif: "周视图推演", agent_dispatch: "智能体排程" };

export function renderHorizonMatrix(root, context) {
  const today = localDate();
  root.innerHTML = `<div class="horizon-command-view view">
    <header class="view-header"><div><span class="eyebrow">L2 / HORIZON MATRIX</span><h1>周视图矩阵与习惯工坊</h1></div><span class="tag" data-matrix-status>等待数据</span></header>
    <section class="panel stack"><div class="panel-title"><div><span class="eyebrow">// SCHEDULE MATRIX</span><h2>课表 / 排程 / 空窗</h2></div><div class="toolbar"><label>起始日 <input type="date" data-matrix-date value="${today}"></label><label>范围 <input type="number" data-matrix-days min="1" max="31" value="7"></label><div class="toolbar matrix-day-shortcuts"><button type="button" data-matrix-shortcut="7">7 天</button><button type="button" data-matrix-shortcut="14">14 天</button><button type="button" data-matrix-shortcut="30">30 天</button></div><button type="button" data-matrix-prev>← 上一周</button><button type="button" data-matrix-next>下一周 →</button><button type="button" data-matrix-refresh>刷新矩阵</button></div></div><div class="matrix-scroll"><div class="matrix-board" data-matrix-board></div></div><div class="matrix-legend"><span class="matrix-key course-key">课表刚性块</span><span class="matrix-key task-key">AI 排程</span><span class="matrix-key habit-key">长期习惯</span><span class="matrix-key free-key">空闲空窗</span><span class="matrix-key done-key">已完成</span><span class="matrix-key skipped-key">已跳过</span></div></section>
    <section class="grid-2"><section class="panel stack"><div class="panel-title"><div><span class="eyebrow">// HABIT RULES</span><h2>长期习惯规则</h2></div></div>
      <form class="stack" data-habit-form><div class="grid-2"><label class="field"><span>习惯名称</span><input name="title" required maxlength="160" placeholder="背单词"></label><label class="field"><span>每次分钟</span><input name="durationMin" type="number" min="1" max="480" value="30" required></label></div>
        <div class="grid-2"><label class="field"><span>频次</span><select name="frequency"><option value="daily">每天</option><option value="weekly">每周自选</option></select></label><label class="field"><span>偏好时段</span><select name="timePreference"><option value="any">不限</option><option value="morning">早晨</option><option value="afternoon">午后</option><option value="evening">晚上</option></select></label></div>
        <fieldset class="weekday-options"><legend>每周执行日</legend>${WEEKDAYS.map((label, index) => `<label><input type="checkbox" name="weekday" value="${index + 1}" checked> ${label}</label>`).join("")}</fieldset>
        <div class="grid-2"><label class="field"><span>截止日期（可选）</span><input name="endDate" type="date"></label><label class="field"><span>固定偏好时段</span><select name="fixedTime"><option value="false">可调整</option><option value="true">固定时段</option></select></label></div>
        <div class="grid-2"><label class="field"><span>例外日期 / 逗号分隔</span><input name="exceptions" placeholder="考试周暂停日"></label><label class="field"><span>排程偏好 / 兜底备注（可选）</span><textarea name="notes" maxlength="500" rows="2" placeholder="如：下午满课则安排在21:00后寝室"></textarea></label></div>
        <input type="hidden" name="ruleId"><input type="hidden" name="status" value="active"><div class="toolbar"><button class="signal-button" type="submit" data-habit-submit>新增习惯规则</button><button type="button" data-habit-cancel hidden>取消编辑</button></div>
      </form><div class="habit-rule-list" data-habit-list></div>
    </section>
    <section class="panel stack"><div class="panel-title"><div><span class="eyebrow">// ROLLING WINDOW</span><h2>生成未来实例</h2></div></div><div class="toolbar"><label>起始日 <input type="date" data-roll-date value="${today}"></label><label>天数 <input type="number" data-roll-days min="1" max="365" value="7"></label><label>截止日期（可选） <input type="date" data-roll-end-date></label><button type="button" data-roll-cover>覆盖整个课表</button><button type="button" data-roll-preview>预览实例</button></div><div data-roll-preview-list class="empty">选择范围后预览规则实例，确认后写入同步账本。</div><button type="button" class="signal-button" data-roll-confirm disabled>确认生成实例</button></section></section>
    <section class="panel stack"><div class="panel-title"><div><span class="eyebrow">// PLAN BATCH HISTORY</span><h2>跨日期撤回历史</h2></div><button type="button" data-batch-refresh>刷新历史</button></div><div class="plan-batch-list" data-batch-list></div></section>
  </div>`;

  const selectedCampus = () => {
    const value = document.querySelector("[data-campus]")?.value || "";
    return value && value !== "default" ? value : "";
  };
  const rollWindow = () => {
    const startDate = root.querySelector("[data-roll-date]").value;
    const endDate = root.querySelector("[data-roll-end-date]").value;
    const days = endDate ? daysBetween(startDate, endDate) + 1 : Number(root.querySelector("[data-roll-days]").value);
    if (!isDate(startDate) || (endDate && !isDate(endDate)) || !Number.isInteger(days) || days < 1 || days > 365) {
      throw new Error("实例范围必须为 1 至 365 天，日期请按 YYYY-MM-DD 填写。");
    }
    return { startDate, endDate, days };
  };
  const board = root.querySelector("[data-matrix-board]");
  let pendingRoll = null;
  let disposed = false;
  let rollCoverageSelected = false;

  function invalidateRollPreview() {
    pendingRoll = null;
    root.querySelector("[data-roll-confirm]").disabled = true;
  }

  async function loadMatrix() {
    const campusId = selectedCampus();
    if (!campusId || campusId === "default") { board.textContent = "请选择已同步的 V2 校区。"; return; }
    const startDate = root.querySelector("[data-matrix-date]").value;
    const days = Number(root.querySelector("[data-matrix-days]").value);
    try {
      const [matrix, snapshot] = await Promise.all([horizonMatrix(campusId, startDate, days), sync()]);
      drawMatrix(matrix, snapshot.entities || []);
      root.querySelector("[data-matrix-status]").textContent = `${matrix.startDate} — ${matrix.endDate} / ${days} 天`;
    } catch (error) { context.toast(error.message); }
  }

  function drawMatrix(matrix, entities) {
    const entityById = new Map(entities.map((item) => [`${item.entityType}:${item.entityId}`, item]));
    const columns = matrix.items.length;
    board.style.gridTemplateColumns = `64px repeat(${columns}, minmax(128px, 1fr))`;
    board.replaceChildren();
    const head = document.createElement("div"); head.className = "matrix-time-head"; head.textContent = "时段"; head.style.gridColumn = "1"; head.style.gridRow = "1"; board.append(head);
    matrix.items.forEach((day, index) => {
      const heading = document.createElement("div"); heading.className = "matrix-day-head";
      heading.style.gridColumn = String(index + 2); heading.style.gridRow = "1";
      heading.textContent = `${WEEKDAYS[day.weekday - 1]} / ${day.date.slice(5)}`;
      heading.dataset.date = day.date;
      heading.classList.toggle("is-today", day.date === localDate());
      board.append(heading);
      const habitCell = document.createElement("div"); habitCell.className = "matrix-habits";
      habitCell.dataset.date = day.date;
      habitCell.style.gridColumn = String(index + 2); habitCell.style.gridRow = "2";
      for (const habit of day.habitInstances) {
        const chip = document.createElement("div"); chip.className = `matrix-habit ${habit.status}`;
        const title = document.createElement("span"); title.textContent = `${habit.title} / ${habit.durationMin} 分`;
        const state = document.createElement("span"); state.className = "tag"; state.textContent = habitStatus(habit.status);
        const actions = document.createElement("div"); actions.className = "matrix-actions";
        for (const [status, text] of [["done", "完成"], ["skipped", "今天跳过"]]) {
          const button = document.createElement("button"); button.type = "button"; button.textContent = text;
          button.addEventListener("click", async () => {
            button.disabled = true;
            try { await updateHabitInstance(habit.ruleId, day.date, status); await loadMatrix(); }
            catch (error) { context.toast(error.message); button.disabled = false; }
          }); actions.append(button);
        }
        chip.append(title, state, actions); habitCell.append(chip);
      }
      if (!day.habitInstances.length) habitCell.textContent = "—";
      board.append(habitCell);
      for (let hour = 0; hour < 16; hour += 1) {
        const minute = (hour + 8) * 60;
        const slot = document.createElement("div"); slot.className = "matrix-hour-slot";
        slot.dataset.date = day.date;
        slot.style.gridColumn = String(index + 2); slot.style.gridRow = String(hour + 3);
        const occupied = day.blocks.some((block) => block.startMin < minute + 60 && block.endMin > minute);
        slot.title = `${day.date} / ${String(hour + 8).padStart(2, "0")}:00 / ${occupied ? "已有安排" : "空闲"}`;
        board.append(slot);
      }
      const freeCell = document.createElement("div"); freeCell.className = "matrix-free-summary";
      freeCell.dataset.date = day.date;
      freeCell.style.gridColumn = String(index + 2); freeCell.style.gridRow = "19";
      freeCell.textContent = `空窗 ${day.free.maxWindowMinutes} 分 / 共 ${day.free.minutes} 分`;
      board.append(freeCell);
      for (const block of day.blocks) {
        const startHour = Math.max(8, Math.min(23, Math.floor(block.startMin / 60)));
        const row = document.createElement("article");
        const statusClass = block.status === "done" ? "is-done" : "";
        row.className = `matrix-block ${block.kind === "course" ? "course-block" : "task-block"} ${statusClass}`;
        const span = Math.max(1, Math.min(4, Math.ceil((block.endMin - block.startMin) / 60)));
        row.style.gridColumn = String(index + 2); row.style.gridRow = `${3 + startHour - 8} / span ${span}`;
        const meta = document.createElement("div"); meta.className = "matrix-block-meta";
        const time = document.createElement("strong"); time.textContent = `${clock(block.startMin)}–${clock(block.endMin)}`;
        const title = document.createElement("span"); title.textContent = block.title;
        meta.append(time);
        let place = null;
        if (block.place) {
          place = document.createElement("small");
          place.textContent = block.place;
        }
        if (block.kind === "task") {
          const actions = document.createElement("div"); actions.className = "matrix-actions";
          const complete = document.createElement("button"); complete.type = "button"; complete.textContent = "完成";
          complete.setAttribute("aria-label", "标记该排程块为完成"); complete.title = "标记该排程块为完成";
          complete.disabled = block.status === "done";
          complete.addEventListener("click", () => mutateBlock(block, "done", entityById, loadMatrix, context)); actions.append(complete);
          const remove = document.createElement("button"); remove.type = "button"; remove.className = "danger-button"; remove.textContent = "删除";
          remove.setAttribute("aria-label", "删除该排程块"); remove.title = "删除该排程块";
          remove.addEventListener("click", () => mutateBlock(block, "delete", entityById, loadMatrix, context)); actions.append(remove);
          meta.append(actions);
        }
        row.append(meta, title);
        if (place) row.append(place);
        board.append(row);
      }
    });
    const times = ["早间习惯", ...Array.from({ length: 16 }, (_, index) => `${String(index + 8).padStart(2, "0")}:00`)];
    const todayColumn = matrix.items.findIndex((day) => day.date === localDate());
    if (todayColumn >= 0) board.querySelectorAll(`[data-date="${localDate()}"]`).forEach((cell) => cell.classList.add("is-today"));
    const clockMinutes = new Date().getHours() * 60 + new Date().getMinutes();
    if (todayColumn >= 0 && clockMinutes >= 480 && clockMinutes <= 1380) {
      const marker = document.createElement("div"); marker.className = "matrix-now-line";
      marker.style.gridColumn = String(todayColumn + 2); marker.style.gridRow = `${3 + Math.floor((clockMinutes - 480) / 60)}`;
      const hourHeight = Number.parseFloat(getComputedStyle(board).getPropertyValue("--matrix-hour-height")) || 68;
      marker.style.setProperty("--now-offset", `${(clockMinutes % 60) / 60 * hourHeight}px`);
      marker.title = `当前时间 ${clock(clockMinutes)}`; board.append(marker);
    }
    times.forEach((time, index) => {
      const label = document.createElement("div"); label.className = "matrix-time-label"; label.textContent = time;
      label.style.gridColumn = "1"; label.style.gridRow = String(index + 2); board.append(label);
    });
  }

  async function refreshHabits() {
    try {
      const host = root.querySelector("[data-habit-list]"); host.replaceChildren();
      if (!selectedCampus()) { host.textContent = "请选择或创建一个 V2 校区后管理习惯规则。"; return; }
      const payload = await habitRules(selectedCampus());
      if (!payload.items.length) { host.textContent = "还没有长期习惯规则。"; return; }
      for (const rule of payload.items) {
        const row = document.createElement("div"); row.className = "habit-rule-row";
        const name = document.createElement("strong"); name.textContent = rule.title;
        const detail = document.createElement("span");
        detail.textContent = `${rule.frequency === "daily" ? "每天" : rule.weekdays.map((day) => WEEKDAYS[day - 1]).join("、")} / ${rule.durationMin} 分 / ${rule.timePreference} / ${rule.fixedTime ? "固定时段" : "可调整"}${rule.endDate ? ` / 截止 ${rule.endDate}` : ""}${rule.notes ? ` / ${rule.notes}` : ""}${rule.exceptions?.length ? ` / 暂停 ${rule.exceptions.join("、")}` : ""}`;
        const edit = document.createElement("button"); edit.type = "button"; edit.textContent = "编辑";
        edit.addEventListener("click", () => editRule(rule));
        const toggle = document.createElement("button"); toggle.type = "button"; toggle.textContent = rule.status === "active" ? "暂停" : "启用";
        toggle.addEventListener("click", async () => {
          try { await patchHabitRule(rule.id, { status: rule.status === "active" ? "paused" : "active" }); await refreshHabits(); await loadMatrix(); }
          catch (error) { context.toast(error.message); }
        });
        const remove = document.createElement("button"); remove.type = "button"; remove.className = "danger-button"; remove.textContent = "删除规则";
        remove.addEventListener("click", async () => {
          try { await removeHabitRule(rule.id); await refreshHabits(); await loadMatrix(); }
          catch (error) { context.toast(error.message); }
        });
        row.append(name, detail, edit, toggle, remove); host.append(row);
      }
    } catch (error) { context.toast(error.message); }
  }

  function editRule(rule) {
    const form = root.querySelector("[data-habit-form]");
    form.elements.ruleId.value = rule.id;
    form.elements.status.value = rule.status;
    form.elements.title.value = rule.title;
    form.elements.durationMin.value = rule.durationMin;
    form.elements.frequency.value = rule.frequency;
    form.elements.timePreference.value = rule.timePreference;
    form.elements.fixedTime.value = String(Boolean(rule.fixedTime));
    form.elements.exceptions.value = (rule.exceptions || []).join(", ");
    form.elements.endDate.value = rule.endDate || "";
    form.elements.notes.value = rule.notes || "";
    form.querySelectorAll("[name=weekday]").forEach((input) => { input.checked = rule.weekdays.includes(Number(input.value)); });
    root.querySelector("[data-habit-submit]").textContent = "保存规则修改";
    root.querySelector("[data-habit-cancel]").hidden = false;
    form.elements.title.focus();
  }

  function resetRuleForm() {
    const form = root.querySelector("[data-habit-form]"); form.reset(); form.elements.ruleId.value = "";
    form.elements.status.value = "active";
    form.elements.durationMin.value = "30";
    form.elements.endDate.value = "";
    form.elements.notes.value = "";
    form.querySelectorAll("[name=weekday]").forEach((input) => { input.checked = true; });
    root.querySelector("[data-habit-submit]").textContent = "新增习惯规则";
    root.querySelector("[data-habit-cancel]").hidden = true;
  }

  root.querySelector("[data-habit-form]").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!selectedCampus()) return context.toast("请选择或创建一个 V2 校区后保存习惯规则。");
    const form = event.currentTarget;
    const weekdays = [...form.querySelectorAll("[name=weekday]:checked")].map((input) => Number(input.value));
    const frequency = form.elements.frequency.value;
    const body = { campusId: selectedCampus(), title: form.elements.title.value.trim(),
      durationMin: Number(form.elements.durationMin.value), frequency,
      weekdays: frequency === "daily" ? [1, 2, 3, 4, 5, 6, 7] : weekdays,
      timePreference: form.elements.timePreference.value, fixedTime: form.elements.fixedTime.value === "true",
      endDate: form.elements.endDate.value || null, notes: form.elements.notes.value.trim(),
      exceptions: form.elements.exceptions.value.split(",").map((item) => item.trim()).filter(Boolean),
      status: form.elements.status.value };
    if (!body.weekdays.length) return context.toast("每周习惯至少选择一天。");
    if (body.exceptions.some((item) => !isDate(item))) return context.toast("暂停日期请按 YYYY-MM-DD 填写。");
    try {
      if (form.elements.ruleId.value) await patchHabitRule(form.elements.ruleId.value, body);
      else await createHabitRule(body);
      resetRuleForm(); await refreshHabits(); await loadMatrix();
    } catch (error) { context.toast(error.message); }
  });
  root.querySelector("[data-habit-cancel]").addEventListener("click", resetRuleForm);
  root.querySelector("[data-matrix-refresh]").addEventListener("click", loadMatrix);
  root.querySelector("[data-matrix-date]").addEventListener("change", loadMatrix);
  root.querySelector("[data-matrix-days]").addEventListener("change", loadMatrix);
  for (const button of root.querySelectorAll("[data-matrix-shortcut]")) {
    button.addEventListener("click", () => {
      root.querySelector("[data-matrix-days]").value = button.dataset.matrixShortcut;
      void loadMatrix();
    });
  }
  root.querySelector("[data-matrix-prev]").addEventListener("click", () => {
    const input = root.querySelector("[data-matrix-date]");
    input.value = addDays(input.value, -7); void loadMatrix();
  });
  root.querySelector("[data-matrix-next]").addEventListener("click", () => {
    const input = root.querySelector("[data-matrix-date]");
    input.value = addDays(input.value, 7); void loadMatrix();
  });

  root.querySelector("[data-roll-cover]").addEventListener("click", async () => {
    if (!selectedCampus()) return context.toast("选择校区后才能读取课表覆盖范围。");
    try {
      invalidateRollPreview();
      const startDate = root.querySelector("[data-roll-date]").value;
      const matrix = await horizonMatrix(selectedCampus(), startDate, 7);
      const endDate = addDays(startDate, matrix.suggestedTermDays - 1);
      root.querySelector("[data-roll-days]").value = matrix.suggestedTermDays;
      root.querySelector("[data-roll-end-date]").value = endDate;
      rollCoverageSelected = true;
    } catch (error) { context.toast(error.message); }
  });
  root.querySelector("[data-roll-days]").addEventListener("input", () => {
    if (rollCoverageSelected) root.querySelector("[data-roll-end-date]").value = "";
    rollCoverageSelected = false; invalidateRollPreview();
  });
  root.querySelector("[data-roll-date]").addEventListener("change", () => {
    if (rollCoverageSelected) root.querySelector("[data-roll-end-date]").value = "";
    rollCoverageSelected = false; invalidateRollPreview();
  });
  root.querySelector("[data-roll-end-date]").addEventListener("change", () => {
    rollCoverageSelected = false; invalidateRollPreview();
  });

  root.querySelector("[data-roll-preview]").addEventListener("click", async () => {
    try {
      const { startDate: from, days } = rollWindow();
      const rules = (await habitRules(selectedCampus())).items;
      const start = new Date(`${from}T12:00:00`);
      pendingRoll = [];
      for (const rule of rules.filter((item) => item.status === "active")) {
        const stored = await habitInstances(rule.id, from, addDays(from, days - 1));
        const existing = new Set(stored.items.map((item) => item.date));
        for (let offset = 0; offset < days; offset += 1) {
          const current = new Date(start); current.setDate(start.getDate() + offset);
          const date = localDateFrom(current);
          if (rule.weekdays.includes(current.getDay() || 7) && date >= (rule.startDate || "0001-01-01")
              && (!rule.endDate || date <= rule.endDate) && !(rule.exceptions || []).includes(date) && !existing.has(date)) {
            pendingRoll.push({ title: rule.title, date, durationMin: rule.durationMin });
          }
        }
      }
      const preview = root.querySelector("[data-roll-preview-list]"); preview.className = "habit-roll-preview";
      preview.textContent = pendingRoll.length ? pendingRoll.map((item) => `${item.date} / ${item.title} / ${item.durationMin} 分钟`).join("\n") : "该时间范围内没有待生成实例。";
      root.querySelector("[data-roll-confirm]").disabled = !pendingRoll.length;
    } catch (error) { pendingRoll = null; root.querySelector("[data-roll-confirm]").disabled = true; context.toast(error.message); }
  });
  root.querySelector("[data-roll-confirm]").addEventListener("click", async (event) => {
    if (!pendingRoll?.length) return;
    event.currentTarget.disabled = true;
    try {
      const range = rollWindow();
      const body = { campusId: selectedCampus(), date: range.startDate, days: range.days };
      if (range.endDate) body.endDate = range.endDate;
      const result = await rollHabitRules(body);
      root.querySelector("[data-roll-preview-list]").textContent = `已生成 ${result.count} 个习惯实例。`;
      pendingRoll = null; await loadMatrix();
    } catch (error) { context.toast(error.message); }
    finally { event.currentTarget.disabled = !pendingRoll?.length; }
  });

  async function refreshBatches() {
    try {
      const host = root.querySelector("[data-batch-list]"); host.replaceChildren();
      if (!selectedCampus()) { host.textContent = "选择校区后查看可撤回批次。"; return; }
      const response = await planBatches(selectedCampus());
      if (!response.items.length) { host.textContent = "还没有已确认的智能体排程批次。"; return; }
      for (const batch of response.items) {
        const row = document.createElement("div"); row.className = "plan-batch-row";
        const detail = document.createElement("span"); detail.textContent = `${batch.affectedDates.join("、") || "无排程日期"} / ${batch.blockCount} 个排程块 / ${KIND_NAMES[batch.source] || batch.source} / ${batch.status}`;
        row.append(detail);
        if (batch.status === "applied") {
          const undo = document.createElement("button"); undo.type = "button"; undo.className = "danger-button"; undo.textContent = "撤回整批";
          undo.addEventListener("click", async () => {
            undo.disabled = true;
            try { await undoPlanBatch(batch.batchId); await refreshBatches(); await loadMatrix(); }
            catch (error) { context.toast(error.message); undo.disabled = false; }
          }); row.append(undo);
        }
        host.append(row);
      }
    } catch (error) { context.toast(error.message); }
  }
  root.querySelector("[data-batch-refresh]").addEventListener("click", refreshBatches);
  if (isConnected()) { void refreshHabits(); void refreshBatches(); void loadMatrix(); }
  else { root.querySelector("[data-matrix-status]").textContent = "连接桌面服务后加载 V2 数据"; }
  const dispose = () => { disposed = true; if (disposed) pendingRoll = null; };
  dispose.refresh = () => {
    if (disposed || !isConnected()) return;
    void refreshHabits();
    void refreshBatches();
    void loadMatrix();
  };
  return dispose;
}

async function mutateBlock(block, action, entities, reload, context) {
  const current = entities.get(`scheduled_block:${block.id}`);
  if (!current) return context.toast("排程块版本已变化，请刷新矩阵后重试。");
  const envelope = { schemaVersion: 2, changeId: crypto.randomUUID(), entityType: "scheduled_block", entityId: block.id,
    campusId: current.campusId, baseRevision: current.revision, revision: current.revision + 1,
    deleted: action === "delete", updatedAt: new Date().toISOString(),
    payload: action === "delete" ? null : { ...current.payload, status: "done" } };
  try {
    const result = await pushSync([envelope]);
    const receipt = result.receipts?.find((item) => (item.clientMutationId || item.changeId) === envelope.changeId);
    if (!receipt || !["applied", "duplicate"].includes(receipt.status)) throw new Error("服务器未确认排程修改。");
    await reload();
  } catch (error) { context.toast(error.message); }
}

function habitStatus(status) { return status === "done" ? "已完成" : status === "skipped" ? "已跳过" : "计划中"; }
function localDate() { return localDateFrom(new Date()); }
function isDate(value) { const date = new Date(`${value}T12:00:00`); return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(date.getTime()) && localDateFrom(date) === value; }
function localDateFrom(value) { return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`; }
function addDays(value, days) { const current = new Date(`${value}T12:00:00`); current.setDate(current.getDate() + days); return localDateFrom(current); }
function daysBetween(first, last) { return Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86_400_000); }
function clock(minutes) { return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`; }
