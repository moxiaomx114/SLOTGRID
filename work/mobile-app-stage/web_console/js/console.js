import { bootstrap, isConnected, restoreSession, sync, syncCursor, syncLedger, waitSync } from "./api.js";
import { icon } from "./icons.js";
import { renderSync } from "./views/sync_workshop.js";
import { renderHorizon } from "./views/horizon.js";
import { renderBlackbox } from "./views/blackbox.js";
import { renderAgentControl } from "./views/agent_control.js";
import { renderCampusTopology } from "./views/campus_topology.js";

const views = { agent: renderAgentControl, horizon: renderHorizon, campus: renderCampusTopology,
  blackbox: renderBlackbox, sync: renderSync };
const host = document.querySelector("[data-view-host]");
const select = document.querySelector("[data-campus]");
const panel = document.querySelector("[data-auth-panel]");
const appFrame = document.querySelector(".app-frame");
const navToggle = document.querySelector("[data-nav-toggle]");
const themeToggle = document.querySelector("[data-theme-toggle]");
const motionToggle = document.querySelector("[data-motion-toggle]");
const viewDetails = {
  agent: ["// L1 / AGENT COMMAND", "智能体总控台"],
  horizon: ["// L2 / HORIZON MATRIX", "周视图与习惯"],
  campus: ["// L3 / CAMPUS TOPOLOGY", "校园拓扑"],
  blackbox: ["// L4 / BLACKBOX & BENCHMARK", "黑匣与基准"],
  sync: ["// L5 / SYNC WORKSHOP", "同步工坊"],
};
const context = {
  toast(message) {
    const item = document.createElement("div");
    item.className = "toast";
    const text = String(message ?? "").trim();
    item.textContent = !text ? "操作失败，请检查输入和服务连接。"
      : /[\u4e00-\u9fff]/.test(text) ? text : `操作失败：${text}`;
    document.querySelector("[data-toast-stack]").append(item);
    setTimeout(() => item.remove(), 3600);
  },
};

async function loadSairaFont() {
  try {
    const response = await fetch(new URL("../fonts/Saira.ttf", import.meta.url), { cache: "force-cache" });
    if (!response.ok) return;
    const encoded = (await response.text()).trim();
    const decoded = atob(encoded);
    const fontData = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
    const face = new FontFace("Saira", fontData.buffer, {
      weight: "100 900",
      stretch: "50% 125%",
    });
    await face.load();
    document.fonts.add(face);
  } catch {
    // The console keeps its declared system-font fallbacks when local font loading is unavailable.
  }
}

void loadSairaFont();

let currentView = "sync";
let disposeView;

function readPreference(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function savePreference(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}

function setIcon(element, name) {
  if (element) element.innerHTML = icon(name);
}

function installIcons() {
  document.querySelectorAll("[data-icon]").forEach((element) => setIcon(element, element.dataset.icon));
}

function installActionIcons(root) {
  const actions = [
    ["[data-topology-save], [data-save-style], [data-import-confirm], [data-create-campus]", "save"],
    ["[data-matrix-refresh], [data-batch-refresh], [data-refresh-pair], [data-refresh-ledger], [data-summary-refresh]", "refresh"],
    ["[data-add-node], [data-add-edge], [data-add-preset], [data-group-add]", "plus"],
    ["[data-agent-confirm], [data-confirm-horizon], [data-confirm-handoff], [data-group-confirm], [data-roll-confirm]", "check"],
    [".danger-button", "trash"],
  ];
  actions.forEach(([selector, name]) => root.querySelectorAll(selector).forEach((button) => {
    if (!button.querySelector(".action-icon")) {
      button.insertAdjacentHTML("afterbegin", icon(name, { size: 16, className: "action-icon" }));
    }
  }));
}

function setTheme(theme) {
  const next = theme === "night" ? "night" : "day";
  document.documentElement.dataset.theme = next;
  themeToggle.setAttribute("aria-pressed", String(next === "night"));
  themeToggle.setAttribute("aria-label", next === "night" ? "切换浅色主题" : "切换深色主题");
  themeToggle.querySelector("[data-theme-label]").textContent = next === "night" ? "深色" : "浅色";
  setIcon(themeToggle.querySelector("[data-icon]"), next === "night" ? "theme-day" : "theme-night");
}

function setMotion(enabled) {
  document.documentElement.dataset.motion = enabled ? "on" : "off";
  motionToggle.setAttribute("aria-pressed", String(enabled));
  motionToggle.setAttribute("aria-label", enabled ? "关闭动效" : "开启动效");
  motionToggle.querySelector("[data-motion-label]").textContent = enabled ? "动效已开" : "动效已关";
}

function setNavCollapsed(collapsed) {
  appFrame.dataset.navCollapsed = String(collapsed);
  navToggle.setAttribute("aria-expanded", String(!collapsed));
  navToggle.setAttribute("aria-label", collapsed ? "展开左侧导航" : "折叠左侧导航");
  navToggle.querySelector(".nav-collapse-label").textContent = collapsed ? "展开导航" : "折叠导航";
  setIcon(navToggle.querySelector("[data-icon]"), collapsed ? "expand" : "collapse");
}

function updateWorkspaceContext() {
  const [eyebrow, title] = viewDetails[currentView];
  document.querySelector("[data-workspace-eyebrow]").textContent = eyebrow;
  document.querySelector("[data-workspace-name]").textContent = title;
}

function showView(name, { preserveHash = false } = {}) {
  disposeView?.();
  currentView = Object.hasOwn(views, name) ? name : "sync";
  document.querySelectorAll("[data-view]").forEach((button) => {
    button.setAttribute("aria-current", String(button.dataset.view === currentView));
  });
  updateWorkspaceContext();
  const root = document.createElement("div");
  host.replaceChildren(root);
  disposeView = views[currentView](root, context);
  installActionIcons(root);
  if (!preserveHash) history.replaceState(null, "", `#${currentView}`);
}

function setTelemetryStatus(name, status) {
  const capsule = document.querySelector('[data-telemetry="' + name + '"]');
  if (capsule) capsule.dataset.status = status;
}

function updateTelemetryStatuses() {
  const online = isConnected();
  setTelemetryStatus("session", online ? "ok" : "muted");
  const mobile = document.querySelector("[data-mobile-state]");
  const channel = document.querySelector("[data-channel-state]");
  const ledger = document.querySelector("[data-v2-state]");
  if (!online) {
    setTelemetryStatus("mobile", "muted");
    setTelemetryStatus("channel", "muted");
    setTelemetryStatus("ledger", "muted");
    return;
  }
  if (mobile) setTelemetryStatus("mobile", /未知|尚未配对/.test(mobile.textContent) ? "warn" : "ok");
  if (channel) setTelemetryStatus("channel", /未知|不可用|离线/.test(channel.textContent) ? "warn" : "ok");
  if (ledger) setTelemetryStatus("ledger", /未知/.test(ledger.textContent) ? "muted" : "ok");
}

function updateSession() {
  const online = isConnected();
  document.querySelector("[data-connection-state]").dataset.connectionState = online ? "online" : "offline";
  document.querySelector("[data-connection-dot]").dataset.state = online ? "online" : "offline";
  document.querySelector("[data-connection-label]").textContent = online ? "桌面会话已连接" : "桌面会话未连接";
  const detail = online ? "浏览器会话有效" : "等待一次性口令";
  document.querySelector("[data-connection-detail]").textContent = detail;
  document.querySelector("[data-session-detail]").textContent = detail;
  if (!online) {
    const mobileState = document.querySelector("[data-mobile-state]");
    const channelState = document.querySelector("[data-channel-state]");
    const v2State = document.querySelector("[data-v2-state]");
    if (mobileState) mobileState.textContent = "手机最近联络未知";
    if (channelState) channelState.textContent = "USB 通道未知";
    if (v2State) v2State.textContent = "V2 实体数据未知";
  }
  panel.classList.toggle("is-hidden", online);
  updateTelemetryStatuses();
}

function applyLedgerSummary(ledger) {
  if (!ledger || typeof ledger !== "object") return;
  const devices = (ledger.devices || []).filter((device) => !device.revoked);
  const latestDevice = devices.slice().sort((left, right) => Date.parse(right.lastSeen || "") - Date.parse(left.lastSeen || ""))[0];
  const mobileState = document.querySelector("[data-mobile-state]");
  if (mobileState) {
    mobileState.textContent = latestDevice?.lastSeen
      ? `手机最近联络 ${new Date(latestDevice.lastSeen).toLocaleString("zh-CN")}`
      : (devices.length ? "手机已配对 · 尚无联络" : "尚未配对手机");
  }
  const tunnel = ledger.usbTunnel || {};
  const channelState = document.querySelector("[data-channel-state]");
  if (channelState) {
    channelState.textContent = `USB 隧道 ${tunnel.reported && !tunnel.stale ? "在线" : "离线"}`;
  }
  const v2State = document.querySelector("[data-v2-state]");
  if (v2State) {
    const campusCount = Number(ledger.entitiesByType?.campus_v2?.activeCount) || 0;
    const courseCount = Number(ledger.entitiesByType?.course_catalog?.activeCount) || 0;
    const eventCount = Number(ledger.entitiesByType?.unified_event?.activeCount) || 0;
    const blockCount = Number(ledger.entitiesByType?.scheduled_block?.activeCount) || 0;
    v2State.textContent = `V2 实体数据 校区 ${campusCount} · 课表 ${courseCount} · 事件 ${eventCount} · 日程块 ${blockCount}`;
  }
  updateTelemetryStatuses();
}

async function refreshTelemetry() {
  if (!isConnected()) return false;
  try {
    const ledger = await syncLedger();
    applyLedgerSummary(ledger);
    return true;
  } catch {
    return false;
  }
}

let syncPollAbort = null;
let syncPollGeneration = 0;
let syncPollRunning = false;

function stopSyncLoop() {
  syncPollGeneration += 1;
  if (syncPollAbort) {
    syncPollAbort.abort();
    syncPollAbort = null;
  }
  syncPollRunning = false;
}

function abortableDelay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function startSyncLoop() {
  if (document.hidden || !isConnected()) {
    stopSyncLoop();
    return;
  }
  if (syncPollRunning) return;
  syncPollGeneration += 1;
  const generation = syncPollGeneration;
  syncPollRunning = true;
  void (async () => {
    let errorStreak = 0;
    try {
      while (generation === syncPollGeneration && !document.hidden && isConnected()) {
        const controller = new AbortController();
        syncPollAbort = controller;
        try {
          const result = await waitSync(syncCursor(), 25, controller.signal);
          if (generation !== syncPollGeneration || document.hidden || !isConnected()) break;
          errorStreak = 0;
          if (result?.changed) {
            const cursor = Number(result.cursor ?? syncCursor()) || 0;
            await Promise.all([refreshCampuses({ silent: true }), refreshTelemetry()]);
            if (generation !== syncPollGeneration || document.hidden || !isConnected()) break;
            window.dispatchEvent(new CustomEvent("slotgrid:v2-sync", { detail: { cursor } }));
          }
        } catch (error) {
          if (error?.name === "AbortError" || controller.signal.aborted
              || generation !== syncPollGeneration || document.hidden || !isConnected()) {
            break;
          }
          errorStreak += 1;
          const backoffMs = Math.min(15000, 1000 * (2 ** Math.min(errorStreak - 1, 4)));
          await abortableDelay(backoffMs, controller.signal);
        } finally {
          if (syncPollAbort === controller) syncPollAbort = null;
        }
      }
    } finally {
      if (generation === syncPollGeneration) {
        syncPollRunning = false;
        syncPollAbort = null;
      }
    }
  })();
}

async function connect(ticket) {
  try {
    await bootstrap(ticket.trim());
    cleanTicketHash();
    panel.querySelector("form").reset();
    updateSession();
    showView(currentView);
    await Promise.all([refreshCampuses({ silent: true }), refreshTelemetry()]);
    startSyncLoop();
  } catch (error) {
    context.toast(error.message);
  }
}

async function refreshCampuses({ silent = false } = {}) {
  if (!isConnected()) return false;
  try {
    const result = await sync();
    const campuses = (result.entities || []).filter((entry) => entry.entityType === "campus_v2" && !entry.deleted);
    if (!campuses.length) return false;
    const previous = select.value;
    const nextValue = campuses.some((entry) => entry.entityId === previous) ? previous : campuses[0].entityId;
    const prevKey = [...select.options].map((option) => `${option.value}:${option.textContent}`).join("|");
    const nextKey = campuses.map((entry) => `${entry.entityId}:${entry.payload?.name || entry.entityId}`).join("|");
    if (prevKey !== nextKey || previous !== nextValue) {
      select.replaceChildren(...campuses.map((entry) => new Option(entry.payload?.name || entry.entityId, entry.entityId)));
      select.value = nextValue;
      showView(currentView);
    }
    return true;
  } catch (error) {
    if (!silent) context.toast(error.message);
    return false;
  }
}
context.refreshCampuses = refreshCampuses;
context.applyLedgerSummary = applyLedgerSummary;
context.refreshTelemetry = refreshTelemetry;

window.addEventListener("session-expired", () => {
  stopSyncLoop();
  updateSession();
  document.querySelector("[data-auth-status]").textContent = "会话已过期，请重新输入一次性口令。";
  showView(currentView);
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopSyncLoop();
    return;
  }
  if (isConnected()) {
    void refreshTelemetry();
    void refreshCampuses({ silent: true });
    startSyncLoop();
  }
});
window.addEventListener("beforeunload", stopSyncLoop);
document.querySelector(".brand").addEventListener("click", () => showView("sync"));
select.addEventListener("change", () => showView(currentView));
document.querySelectorAll("[data-view]").forEach((button) => button.addEventListener("click", () => {
  showView(button.dataset.view);
  void refreshCampuses({ silent: true });
  void refreshTelemetry();
}));
installIcons();
const savedTheme = readPreference("slotgrid.console.theme");
setTheme(savedTheme === "night" ? "night" : "day");
setMotion(readPreference("slotgrid.console.motion") !== "off");
setNavCollapsed(readPreference("slotgrid.console.nav-collapsed") === "true");

themeToggle.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "night" ? "day" : "night";
  setTheme(next);
  savePreference("slotgrid.console.theme", next);
});
motionToggle.addEventListener("click", (event) => {
  const disabled = document.documentElement.dataset.motion === "off";
  setMotion(disabled);
  savePreference("slotgrid.console.motion", disabled ? "on" : "off");
});
navToggle.addEventListener("click", () => {
  const collapsed = appFrame.dataset.navCollapsed !== "true";
  setNavCollapsed(collapsed);
  savePreference("slotgrid.console.nav-collapsed", String(collapsed));
});
document.querySelector("[data-ticket-form]").addEventListener("submit", (event) => {
  event.preventDefault();
  connect(new FormData(event.currentTarget).get("ticket"));
});
function initialRoute() {
  const fragment = location.hash.slice(1);
  const params = new URLSearchParams(fragment);
  const explicitView = params.get("view");
  const directView = views[fragment] ? fragment : "";
  return { ticket: params.get("ticket"), view: views[explicitView] ? explicitView : directView || "sync" };
}

function cleanTicketHash() {
  const { view } = initialRoute();
  history.replaceState(null, "", `${location.pathname}${location.search}#${view}`);
}

const route = initialRoute();
showView(route.view, { preserveHash: Boolean(route.ticket) });
void (async () => {
  try {
    const restored = await restoreSession();
    if (restored) {
      updateSession();
      showView(route.view);
      await Promise.all([refreshCampuses({ silent: true }), refreshTelemetry()]);
      startSyncLoop();
      return;
    }
  } catch (error) {
    context.toast(error.message);
  }
  updateSession();
  if (route.ticket) await connect(route.ticket);
})();
window.setInterval(() => {
  if (!document.hidden && isConnected()) void refreshTelemetry();
}, 15000);
