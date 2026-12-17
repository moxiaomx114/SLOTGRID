const state = { csrf: "", connected: false, cursor: 0 };

function trackCursor(payload, { exact = false } = {}) {
  if (!payload || typeof payload !== "object") return payload;
  const candidates = [payload.cursor, payload.nextCursor, payload.latestSeq, payload.maxSeq];
  for (const value of candidates) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed >= 0) {
      state.cursor = exact ? parsed : Math.max(state.cursor, parsed);
      break;
    }
  }
  return payload;
}

async function request(path, options = {}) {
  const init = { credentials: "include", ...options, headers: { ...(options.headers || {}) } };
  if (init.body && typeof init.body !== "string") {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(init.body);
  }
  if (state.csrf && ["POST", "PATCH", "PUT", "DELETE"].includes((init.method || "GET").toUpperCase())) {
    init.headers["x-csrf-token"] = state.csrf;
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if (error?.name === "AbortError" || init.signal?.aborted) throw error;
    throw new Error("无法连接桌面服务，请检查服务是否已启动。");
  }
  const type = response.headers.get("content-type") || "";
  const body = type.includes("json") ? await response.json() : await response.text();
  if (!response.ok) {
    if (response.status === 401 && state.connected) {
      state.connected = false;
      state.csrf = "";
      state.cursor = 0;
      window.dispatchEvent(new Event("session-expired"));
    }
    const detail = body?.error?.message || body?.detail;
    const fallback = {
      401: "请使用有效的一次性口令连接桌面服务。",
      403: "当前会话无权执行此操作。",
      404: "找不到所选记录，请刷新后重试。",
      409: "记录已更新，请刷新后重试。",
      413: "上传内容过大，请缩小文件后重试。",
      422: "提交内容有误，请检查填写的参数。",
    };
    const message = typeof detail === "string" && /[\u4e00-\u9fff]/.test(detail)
      ? detail : fallback[response.status] || `请求失败，状态码 ${response.status}。`;
    const error = new Error(message);
    error.status = response.status;
    error.body = body;
    throw error;
  }
  return body;
}

export async function bootstrap(ticket) {
  const payload = await request("/web/api/bootstrap", { method: "POST", body: { ticket } });
  state.csrf = payload.csrf_token || "";
  state.connected = true;
  state.cursor = 0;
  return payload;
}

export async function restoreSession() {
  try {
    const payload = await request("/web/api/state", { cache: "no-store" });
    if (typeof payload.csrf_token !== "string" || !payload.csrf_token) return false;
    state.csrf = payload.csrf_token;
    state.connected = true;
    return payload;
  } catch (error) {
    state.csrf = "";
    state.connected = false;
    state.cursor = 0;
    if (error.status !== 401 && error.status !== 403) throw error;
    return false;
  }
}

export async function health() { return request("/health"); }
export async function sync(params = "") {
  const payload = await request(`/api/v2/sync${params}`);
  return trackCursor(payload, { exact: !params });
}
export async function pushSync(changes, { conflictStrategy = "lww" } = {}) {
  const payload = await request("/api/v2/sync", { method: "POST", body: { schemaVersion: 2, conflictStrategy, changes } });
  return trackCursor(payload);
}
export async function waitSync(cursor = state.cursor, timeout = 25, signal = undefined) {
  const query = new URLSearchParams({
    cursor: String(Math.max(0, Number(cursor) || 0)),
    timeout: String(Math.max(1, Math.min(60, Number(timeout) || 25))),
  });
  const payload = await request(`/api/v2/sync/wait?${query}`, { cache: "no-store", signal });
  return trackCursor(payload);
}
export async function historyV2(params = {}) {
  const query = new URLSearchParams();
  const limit = Number(params.limit ?? 20);
  if (Number.isFinite(limit) && limit > 0) query.set("limit", String(Math.trunc(limit)));
  if (params.entityType) query.set("entityType", String(params.entityType));
  if (params.entityId) query.set("entityId", String(params.entityId));
  const suffix = query.toString() ? `?${query}` : "";
  return request(`/api/v2/history${suffix}`, { cache: "no-store", signal: params.signal });
}
export async function rollbackHistoryV2(historyId) {
  const payload = await request(`/api/v2/history/${encodeURIComponent(historyId)}/rollback`, {
    method: "POST",
    body: {},
  });
  return trackCursor(payload);
}
export async function conflicts() { return request("/api/v2/conflicts"); }
export async function resolveConflict(id, body) { return request(`/api/v2/conflicts/${encodeURIComponent(id)}`, { method: "PATCH", body }); }
export async function runs(params = "") { return request(`/api/v2/runs${params}`); }
export async function run(id, params = "") { return request(`/api/v2/runs/${encodeURIComponent(id)}${params}`); }
export async function runEvents(id, afterSeq = 0) {
  const query = new URLSearchParams({ afterSeq: String(afterSeq) });
  return run(id, `?${query}`);
}
export async function createRun(kind, campusId, input, idempotencyKey = crypto.randomUUID()) {
  return request("/api/v2/runs", { method: "POST", body: { schemaVersion: 2, kind, campusId, input, idempotencyKey } });
}
export async function patchRun(id, body) { return request(`/api/v2/runs/${encodeURIComponent(id)}`, { method: "PATCH", body }); }
export async function evidence(id, format = "json") { return request(`/api/v2/runs/${encodeURIComponent(id)}/evidence?format=${format}`); }
export async function generateBuildingStyle(body) { return request("/api/v2/buildings/style-generate", { method: "POST", body }); }
export async function pairStatus(id) { return request(`/pair/status/${encodeURIComponent(id)}`); }
export async function pairRequest(code, device_name) { return request("/pair/request", { method: "POST", body: { code, device_name } }); }
export async function pairing() { return request("/api/v2/pairing"); }
export async function syncLedger() {
  const payload = await request("/api/v2/sync/ledger", { cache: "no-store" });
  return trackCursor(payload);
}
export async function approvePairing(id) { return request(`/api/v2/pairing/${encodeURIComponent(id)}/approve`, { method: "POST", body: {} }); }
export async function rejectPairing(id) { return request(`/api/v2/pairing/${encodeURIComponent(id)}/reject`, { method: "POST", body: {} }); }
export async function revokeDevice(id) { return request(`/api/v2/pairing/devices/${encodeURIComponent(id)}`, { method: "DELETE" }); }
export async function deleteRevokedDevice(id) { return request(`/api/v2/pairing/devices/${encodeURIComponent(id)}/delete`, { method: "DELETE" }); }
export async function maintainSandbox(action) { return request("/api/v2/sandbox/maintenance", { method: "POST", body: { action } }); }
export async function llmStatus() { return request("/api/v2/llm/status", { cache: "no-store" }); }
export async function saveLlmConfig(body) { return request("/api/v2/llm/config", { method: "POST", body }); }
export async function testLlmConfig() { return request("/api/v2/llm/test", { method: "POST", body: {} }); }
export async function dispatchAgent(body) { return request("/api/v2/agent/dispatch", { method: "POST", body }); }
export async function confirmAgentRun(runId) { return request(`/api/v2/runs/${encodeURIComponent(runId)}/confirm`, { method: "POST", body: {} }); }
export async function undoPlanBatch(batchId) { return request(`/api/v2/plan-batches/${encodeURIComponent(batchId)}/undo`, { method: "POST", body: {} }); }
export async function habitRules(campusId) {
  const query = campusId ? `?campusId=${encodeURIComponent(campusId)}` : "";
  return request(`/api/v2/habit-rules${query}`, { cache: "no-store" });
}
export async function habitInstances(ruleId, fromDate, toDate) {
  const query = new URLSearchParams({ from: fromDate, to: toDate });
  return request(`/api/v2/habit-rules/${encodeURIComponent(ruleId)}/instances?${query}`, { cache: "no-store" });
}
export async function rollHabitRules(body) { return request("/api/v2/habit-rules/roll", { method: "POST", body }); }
export async function updateHabitInstance(ruleId, date, status) {
  return request(`/api/v2/habit-rules/${encodeURIComponent(ruleId)}/instances/${encodeURIComponent(date)}`, {
    method: "PATCH", body: { status },
  });
}
export async function createHabitRule(body) { return request("/api/v2/habit-rules", { method: "POST", body }); }
export async function patchHabitRule(id, body) { return request(`/api/v2/habit-rules/${encodeURIComponent(id)}`, { method: "PATCH", body }); }
export async function deleteHabitRule(id) { return request(`/api/v2/habit-rules/${encodeURIComponent(id)}`, { method: "DELETE" }); }
export async function horizonMatrix(campusId, startDate, days = 7) {
  if (!Number.isInteger(days) || days < 1 || days > 31) {
    throw new Error("矩阵范围必须为 1 至 31 天。");
  }
  const query = new URLSearchParams({ campus_id: campusId, start_date: startDate, days: String(days) });
  return request(`/api/v2/horizon/matrix?${query}`, { cache: "no-store" });
}
export async function planBatches(campusId = "") {
  const query = campusId ? `?campusId=${encodeURIComponent(campusId)}` : "";
  return request(`/api/v2/plan-batches${query}`, { cache: "no-store" });
}
export async function benchmarkSummary(format = "json") { return request(`/api/v2/benchmarks/summary?format=${encodeURIComponent(format)}`, { cache: "no-store" }); }
export function isConnected() { return state.connected; }
export function syncCursor() { return state.cursor; }

