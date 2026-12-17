import {
  approvePairing, conflicts, createRun, health, historyV2, isConnected, pairing, syncLedger,
  patchRun, pushSync, rejectPairing, resolveConflict, revokeDevice, deleteRevokedDevice, rollbackHistoryV2, run, sync,
} from "../api.js";
import { label } from "../labels.js";


const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[character]));

function showConflictDialogV2(item, context, refresh, totalCount = 1) {
  const dialog = document.createElement("dialog");
  dialog.className = "conflict-dialog";
  const section = (title, value) => `<section><h3>${title}</h3><pre>${escapeHtml(JSON.stringify(value ?? null, null, 2))}</pre></section>`;
  const countNote = totalCount > 1 ? ` · 剩余 ${totalCount} 条待处理` : "";
  dialog.innerHTML = `<div class="panel-title"><h2>同步冲突 / ${escapeHtml(label(item.entityType))} / ${escapeHtml(item.entityId)}</h2><button type="button" data-close>关闭</button></div><p>当前 revision ${Number(item.currentRevision) || 0} · 设备 ${escapeHtml(item.actorDeviceId || "未知")}${countNote}</p><p>传入删除状态 ${item.incomingDeleted ? "已删除" : "未删除"}</p><div class="grid-2">${section("当前内容", item.currentPayload)}${section("传入内容", item.incomingPayload)}</div><label for="merged-payload">人工合并 JSON</label><textarea id="merged-payload" data-merged-payload rows="10">${escapeHtml(JSON.stringify(item.currentPayload ?? {}, null, 2))}</textarea><div class="status-line" data-dialog-status></div><div class="toolbar"><button data-choice="keep_current">保留本机内容</button><button class="signal-button" data-choice="apply_incoming">采用传入内容</button><button data-choice="use_merged">提交合并 JSON</button></div>`;
  const statusLine = dialog.querySelector("[data-dialog-status]");
  const choiceButtons = [...dialog.querySelectorAll("[data-choice]")];
  dialog.querySelector("[data-close]").addEventListener("click", () => dialog.close());
  choiceButtons.forEach((button) => button.addEventListener("click", async () => {
    const body = { expectedRevision: item.currentRevision, choice: button.dataset.choice };
    if (body.choice === "use_merged") {
      try { body.mergedPayload = JSON.parse(dialog.querySelector("[data-merged-payload]").value); }
      catch {
        statusLine.textContent = "合并内容不是合法 JSON，请检查后再提交。";
        context.toast(statusLine.textContent);
        return;
      }
    }
    choiceButtons.forEach((itemButton) => { itemButton.disabled = true; });
    statusLine.textContent = "正在提交处理…";
    try {
      await resolveConflict(item.conflictId, body);
      dialog.close();
      context.toast("冲突已处理。");
      await refresh();
    } catch (error) {
      if (error.status === 409) {
        dialog.close();
        context.toast(error.message || "冲突版本已变化，正在刷新…");
        await refresh();
        return;
      }
      choiceButtons.forEach((itemButton) => { itemButton.disabled = false; });
      statusLine.textContent = error.message || "冲突提交失败，请重试。";
      context.toast(statusLine.textContent);
    }
  }));
  document.body.append(dialog);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dialog.showModal();
}

function requireReceipts(response, envelopes) {
  const receipts = Array.isArray(response?.receipts) ? response.receipts : [];
  const byId = new Map(receipts.map((receipt) => [String(receipt.clientMutationId ?? receipt.changeId ?? ""), receipt]));
  for (const envelope of envelopes) {
    const receipt = byId.get(envelope.changeId);
    if (!receipt) throw new Error(`服务器没有返回变更 ${envelope.changeId} 的回执。`);
    if (receipt.status !== "applied" && receipt.status !== "duplicate") {
      const reason = typeof receipt.reason === "string" ? receipt.reason : "服务器未接受这条变更。";
      const error = new Error(reason);
      error.status = receipt.status === "conflict" ? 409 : 422;
      throw error;
    }
    if (!Number.isInteger(receipt.revision) || receipt.revision < 0) {
      throw new Error("服务器回执缺少有效 revision，校区内容尚未确认保存。");
    }
  }
  return envelopes.map((envelope) => byId.get(envelope.changeId));
}

export function renderSync(root, context) {
  root.innerHTML = `<div class="view">
    <div class="view-header"><div><div class="eyebrow">L5 / SYNC WORKSHOP</div><h1>设备与同步工坊</h1></div><div class="status-line" data-sync-status>等待连接桌面服务</div></div>
    <div class="panel toolbar"><button data-refresh-pair>刷新配对信息</button><button data-open-conflicts>同步冲突 <span data-conflict-count>0</span></button><button type="button" data-campus-nav>前往 L3 校园拓扑编辑地图</button><span data-pair-state class="tag">等待连接</span></div>
    <section class="panel is-hidden stack" data-pair-details>
      <div class="toolbar"><strong>配对方式</strong><button type="button" data-pair-mode="usb" class="signal-button">USB 数据线直连（推荐 · 免 Wi-Fi）</button><button type="button" data-pair-mode="lan" class="is-hidden">局域网 HTTPS 直连</button><button type="button" data-copy-pair>复制 USB 配对串</button><span data-lan-warning class="is-hidden">局域网直连仅限可信私有网络，手机将校验证书指纹。</span></div>
      <div class="pairing-card"><img data-pair-qr alt="手机扫描此配对二维码"><div class="stack"><strong data-pair-mode-label>USB 数据线直连</strong><span data-pair-base-url></span><span data-pair-fingerprint></span></div></div>
      <div class="grid-2"><div><h3>待审批请求</h3><div class="stack" data-pair-requests></div></div><div><div class="panel-title"><h3>已配对设备</h3><button type="button" class="danger-button is-hidden" data-clear-revoked>清空已吊销</button></div><div class="stack" data-pair-devices></div></div></div>
    </section>
    <section class="panel stack" data-course-import><div class="panel-title"><h2>课表导入沙箱</h2><small>xlsx / ics / csv / txt</small></div><ol class="import-steps" data-import-steps><li data-step="choose" data-active="true"><b>01</b><span>选择文件</span></li><li data-step="parse"><b>02</b><span>沙箱解析</span></li><li data-step="preview"><b>03</b><span>校验预览</span></li><li data-step="confirm"><b>04</b><span>确认入库</span></li></ol><input data-import-file type="file" accept=".xlsx,.ics,.csv,.txt"><div class="status-line" data-import-status>选择本地课表文件，在沙箱中预览导入结果。</div><div data-import-results class="stack"></div><div class="toolbar"><button data-import-run>在沙箱中解析</button><button data-import-confirm class="signal-button" disabled>确认导入</button></div></section>
  </div>`;

  const ledgerPanel = document.createElement("section");
  ledgerPanel.className = "panel stack";
  ledgerPanel.innerHTML = `<div class="panel-title"><div><span class="eyebrow">// V2 LEDGER</span><h2>同步账本</h2></div><span data-ledger-status>等待桌面会话</span></div><div class="ledger-table-wrap"><table class="table ledger-table"><thead><tr><th>实体类型</th><th>有效数</th><th>删除数</th><th>最新 revision</th></tr></thead><tbody data-ledger-entities></tbody></table></div><div data-ledger-devices class="stack"></div><div data-ledger-access class="status-line"></div><div data-ledger-usb class="status-line"></div>`;
  const emptyCampusPanel = document.createElement("section");
  emptyCampusPanel.className = "panel stack is-hidden";
  emptyCampusPanel.dataset.emptyCampus = "";
  emptyCampusPanel.innerHTML = `<h2>服务端尚无真实校区</h2><p>从已配对手机执行一次同步，自动导入真实校区与课表。</p><h3>在桌面端新建真实校区</h3><div class="field"><label for="new-campus-name">校区名称</label><input id="new-campus-name" data-new-campus-name></div><div class="field"><label for="new-campus-nodes">初始节点 JSON</label><textarea id="new-campus-nodes" data-new-campus-nodes rows="7">[{"id":"main-gate","name":"主校门","code":"GATE","kind":"teaching","x":20,"y":20,"w":12,"d":10,"h":8,"open":"全天","peakQueue":"0","aliases":[]}]</textarea></div><div class="field"><label for="new-campus-edges">初始路段 JSON</label><textarea id="new-campus-edges" data-new-campus-edges rows="4">[]</textarea></div><div class="field"><label for="new-campus-periods">有效 periodSchedule JSON</label><textarea id="new-campus-periods" data-new-campus-periods rows="7">{"id":"desktop-custom","name":"自定义课表","periods":[{"startTime":"08:00","endTime":"08:45"},{"startTime":"09:00","endTime":"09:45"}],"morningCount":2,"afternoonCount":0,"eveningCount":0}</textarea></div><button data-preview-campus>预览校区</button><pre data-campus-preview class="is-hidden"></pre><button class="signal-button" data-create-campus disabled>确认并提交首个 V2 envelope</button>`;
  const historyPanel = document.createElement("section");
  historyPanel.className = "panel stack";
  historyPanel.dataset.historyPanel = "";
  historyPanel.innerHTML = `<div class="panel-title"><div><span class="eyebrow">// CROSS-DEVICE HISTORY</span><h2>最近 20 步跨端变更历史</h2></div><button type="button" data-refresh-history>刷新历史</button></div><div class="stack" data-history-list><div class="empty">连接桌面服务后查看最近跨端变更历史。</div></div>`;
  const syncToolbar = root.querySelector("[data-refresh-pair]").closest(".toolbar");
  const refreshLedgerButton = document.createElement("button");
  refreshLedgerButton.type = "button";
  refreshLedgerButton.dataset.refreshLedger = "";
  refreshLedgerButton.textContent = "刷新同步账本";
  syncToolbar.insertBefore(refreshLedgerButton, root.querySelector("[data-open-conflicts]"));
  syncToolbar.after(ledgerPanel, emptyCampusPanel, historyPanel);
  let pendingCampus = null;
  let campus = { id: "", nodes: [], edges: [] };
  let campusRevision = 0;
  let importRun = null;
  const refreshConflicts = async () => {
    if (!isConnected()) return context.toast("请先连接桌面会话，再查看同步冲突。");
    const result = await conflicts();
    root.querySelector("[data-conflict-count]").textContent = result.items.length;
    refreshLedger().catch(() => {});
    if (result.items.length) showConflictDialogV2(result.items[0], context, refreshConflicts, result.items.length);
    else context.toast("没有待解决的冲突");
  };
  const loadCampus = async (preferredId = "") => {
    const snapshot = await sync();
    const campuses = (snapshot.entities || []).filter((entry) => entry.entityType === "campus_v2" && !entry.deleted);
    const selected = campuses.find((entry) => entry.entityId === preferredId) || campuses[0];
    if (!selected?.payload) {
      campus = { id: "", nodes: [], edges: [] };
      campusRevision = 0;
    }
    const globalSelect = document.querySelector("[data-campus]");
    if (campuses.length) {
      globalSelect.replaceChildren(...campuses.map((entry) => {
        const option = document.createElement("option"); option.value = entry.entityId;
        option.textContent = entry.payload?.name || "默认校区"; return option;
      }));
    }
    if (selected?.payload) {
      root.querySelector("[data-empty-campus]").classList.add("is-hidden");
      campus = selected.payload;
      campusRevision = selected.revision;
      if (globalSelect) globalSelect.value = campus.id;
      root.querySelector("[data-sync-status]").textContent = `已加载校区版本 ${campusRevision}`;
    } else {
      root.querySelector("[data-sync-status]").textContent = "尚未同步校区数据";
    }
    root.querySelector("[data-empty-campus]").classList.toggle("is-hidden", Boolean(campus.nodes?.length));
  };

  const refreshLedger = async () => {
    if (!isConnected()) {
      root.querySelector("[data-ledger-status]").textContent = "请先连接桌面会话";
      return;
    }
    const ledger = await syncLedger();
    const types = ["campus_v2", "course_catalog", "unified_event", "scheduled_block", "day_override", "rest_rules", "episodic_sample", "l3_memory"];
    root.querySelector("[data-ledger-status]").textContent = `开放冲突 ${ledger.openConflictCount ?? 0}`;
    root.querySelector("[data-conflict-count]").textContent = ledger.openConflictCount ?? 0;
    root.querySelector("[data-ledger-entities]").innerHTML = types.map((type) => {
      const item = ledger.entitiesByType?.[type] || {};
      return `<tr><th scope="row">${escapeHtml(label(type))}</th><td>${Number(item.activeCount) || 0}</td><td>${Number(item.deletedCount) || 0}</td><td>${Number(item.maxRevision) || 0}</td></tr>`;
    }).join("");
    const devices = (ledger.devices || []).filter((device) => !device.revoked);
    const latestDevice = devices.slice().sort((left, right) => Date.parse(right.lastSeen || "") - Date.parse(left.lastSeen || ""))[0];
    root.querySelector("[data-ledger-devices]").innerHTML = devices.map((device) => {
      const applied = Object.entries(device.appliedRevisions || {}).map(([type, item]) => `${escapeHtml(label(type))} ${Number(item.maxRevision) || 0}`).join(" · ") || "尚无已应用 revision";
      const lastSeen = device.lastSeen ? new Date(device.lastSeen).toLocaleString("zh-CN") : "从未联络";
      return `<div class="status-line"><strong>${escapeHtml(device.name || device.deviceId)}</strong> · 最近联络 ${escapeHtml(lastSeen)}<br>手机已应用 revision ${applied}</div>`;
    }).join("") || "<div class=empty>尚无已配对手机</div>";
    root.querySelector("[data-ledger-access]").textContent = `L2 情景样本授权 ${ledger.authorization?.allowL2Samples ? "已允许" : "未允许"} · L3 记忆授权 ${ledger.authorization?.allowL3Memory ? "已允许" : "未允许"}`;
    const tunnel = ledger.usbTunnel || {};
    root.querySelector("[data-ledger-usb]").textContent = `USB 隧道 ${tunnel.reported && !tunnel.stale ? "在线" : "离线或状态过期"} · ADB ${tunnel.adbAvailable ? "可用" : "不可用"} · 端口 ${tunnel.port ?? "未知"}`;
    if (typeof context.applyLedgerSummary === "function") {
      context.applyLedgerSummary(ledger);
    } else {
      const mobileState = document.querySelector("[data-mobile-state]");
      if (mobileState) mobileState.textContent = latestDevice?.lastSeen ? `手机最近联络 ${new Date(latestDevice.lastSeen).toLocaleString("zh-CN")}` : "手机最近联络未知";
      const channelState = document.querySelector("[data-channel-state]");
      if (channelState) channelState.textContent = `USB 隧道 ${tunnel.reported && !tunnel.stale ? "在线" : "离线"}`;
      const v2State = document.querySelector("[data-v2-state]");
      if (v2State) {
        const campusCount = Number(ledger.entitiesByType?.campus_v2?.activeCount) || 0;
        const courseCount = Number(ledger.entitiesByType?.course_catalog?.activeCount) || 0;
        const eventCount = Number(ledger.entitiesByType?.unified_event?.activeCount) || 0;
        const blockCount = Number(ledger.entitiesByType?.scheduled_block?.activeCount) || 0;
        v2State.textContent = `V2 实体数据 校区 ${campusCount} · 课表 ${courseCount} · 事件 ${eventCount} · 日程块 ${blockCount}`;
      }
    }
    const hasCampus = (ledger.entitiesByType?.campus_v2?.activeCount || 0) > 0;
    emptyCampusPanel.classList.toggle("is-hidden", hasCampus);
  };

  const refreshHistory = async () => {
    const historyList = root.querySelector("[data-history-list]");
    if (!historyList || disposed) return;
    if (!isConnected()) {
      historyList.innerHTML = '<div class="empty">连接桌面服务后查看最近跨端变更历史。</div>';
      return;
    }
    const result = await historyV2({ limit: 20 });
    const items = Array.isArray(result?.items) ? result.items : [];
    historyList.replaceChildren();
    if (!items.length) {
      historyList.innerHTML = '<div class="empty">暂无跨端变更历史。</div>';
      return;
    }
    for (const item of items) {
      const row = document.createElement("div");
      row.className = "detail-row";
      const info = document.createElement("div");
      info.className = "stack";
      const title = document.createElement("strong");
      title.textContent = item.summary || `${label(item.entityType)} · ${item.entityId}`;
      const meta = document.createElement("span");
      meta.className = "status-line";
      const when = item.createdAt ? new Date(item.createdAt).toLocaleString("zh-CN") : "未知时间";
      meta.textContent = `${label(item.entityType)} / ${item.entityId} · v${item.prevRevision ?? 0} → v${item.newRevision ?? 0} · 设备 ${item.actorDeviceId || "未知"} · ${when}${item.revertsHistoryId ? " · 回退操作" : ""}`;
      info.append(title, meta);
      const rollbackBtn = document.createElement("button");
      rollbackBtn.type = "button";
      rollbackBtn.dataset.rollbackHistory = item.historyId || "";
      rollbackBtn.textContent = "回退到此前";
      rollbackBtn.disabled = item.canRollback === false;
      rollbackBtn.addEventListener("click", async () => {
        rollbackBtn.disabled = true;
        try {
          await rollbackHistoryV2(item.historyId);
          await Promise.all([
            loadCampus(document.querySelector("[data-campus]")?.value || campus.id || ""),
            refreshLedger(),
            refreshHistory(),
          ]);
          if (typeof context.refreshCampuses === "function") {
            await context.refreshCampuses({ silent: true });
          }
          context.toast("已回退到选定变更之前。");
        } catch (error) {
          context.toast(error.message);
          rollbackBtn.disabled = item.canRollback === false;
        }
      });
      row.append(info, rollbackBtn);
      historyList.append(row);
    }
  };

  const previewCampus = () => {
    if (!isConnected()) throw new Error("请先连接桌面会话，再创建校区。");
    const name = root.querySelector("[data-new-campus-name]").value.trim();
    const nodes = JSON.parse(root.querySelector("[data-new-campus-nodes]").value);
    const edges = JSON.parse(root.querySelector("[data-new-campus-edges]").value);
    const periodSchedule = JSON.parse(root.querySelector("[data-new-campus-periods]").value);
    const nodeIds = Array.isArray(nodes) ? nodes.map((node) => node?.id) : [];
    const ids = new Set(nodeIds);
    const nodeKinds = new Set(["teaching", "dorm", "library", "canteen", "depot"]);
    const edgeAttrs = new Set(["normal", "stairs", "blocked"]);
    const minute = (time) => {
      const match = /^(\d{2}):(\d{2})$/.exec(String(time));
      return match && Number(match[1]) < 24 && Number(match[2]) < 60 ? Number(match[1]) * 60 + Number(match[2]) : null;
    };
    if (!name || !Array.isArray(nodes) || !nodes.length
        || nodes.some((node) => !node || typeof node.id !== "string" || !node.id || typeof node.name !== "string" || !node.name
          || typeof node.code !== "string" || !node.code || !nodeKinds.has(node.kind)
          || ["x", "y", "w", "d", "h"].some((field) => typeof node[field] !== "number" || !Number.isFinite(node[field]))
          || node.w <= 0 || node.d <= 0 || node.h <= 0 || typeof node.open !== "string" || typeof node.peakQueue !== "string"
          || (node.aliases !== undefined && (!Array.isArray(node.aliases) || node.aliases.some((alias) => typeof alias !== "string")))
          || nodeIds.filter((id) => id === node.id).length !== 1)) {
      throw new Error("请填写校区名称和有效节点。节点需包含唯一 id、name、code、kind、坐标、尺寸、open 与 peakQueue。");
    }
    if (!Array.isArray(edges) || edges.some((edge) => !edge || typeof edge.id !== "string" || !edge.id
        || !ids.has(edge.from) || !ids.has(edge.to) || !edgeAttrs.has(edge.attr)
        || typeof edge.walkMin !== "number" || !Number.isFinite(edge.walkMin) || edge.walkMin < 0
        || (edge.bikeMin !== undefined && (typeof edge.bikeMin !== "number" || !Number.isFinite(edge.bikeMin) || edge.bikeMin < 0)))) {
      throw new Error("路段 JSON 无效。每条路段需包含 id、现有 from/to 节点、有效 attr 和非负 walkMin。");
    }
    if (typeof periodSchedule.id !== "string" || !periodSchedule.id || typeof periodSchedule.name !== "string" || !periodSchedule.name
        || !Array.isArray(periodSchedule.periods) || !periodSchedule.periods.length
        || periodSchedule.periods.some((period) => minute(period.startTime) === null || minute(period.endTime) === null || minute(period.endTime) <= minute(period.startTime))) throw new Error("periodSchedule 无效，请为每节课填写有效且结束晚于开始的 HH:MM 时间。");
    const id = `custom:desktop-${crypto.randomUUID()}`;
    pendingCampus = { id, school: name, name, short: name.slice(0, 8), defaultStartNodeId: nodes[0].id,
      defaultGoalNodeId: nodes[0].id, nodes, edges, periodSchedule, builtin: false, updatedAt: new Date().toISOString() };
    root.querySelector("[data-campus-preview]").textContent = JSON.stringify(pendingCampus, null, 2);
    root.querySelector("[data-campus-preview]").classList.remove("is-hidden");
    root.querySelector("[data-create-campus]").disabled = false;
  };

  root.querySelector("[data-preview-campus]").addEventListener("click", () => {
    try { previewCampus(); } catch (error) { pendingCampus = null; root.querySelector("[data-create-campus]").disabled = true; context.toast(error.message); }
  });
  root.querySelector("[data-create-campus]").addEventListener("click", async () => {
    if (!isConnected()) return context.toast("请先连接桌面会话，再创建校区。");
    if (!pendingCampus) return context.toast("请先预览并确认有效的校区信息。");
    const envelope = { schemaVersion: 2, changeId: crypto.randomUUID(), entityType: "campus_v2", entityId: pendingCampus.id,
      campusId: pendingCampus.id, baseRevision: 0, revision: 1, deleted: false, updatedAt: pendingCampus.updatedAt, payload: pendingCampus };
    try {
      const response = await pushSync([envelope]);
      const receipts = requireReceipts(response, [envelope]);
      campusRevision = Number(receipts[0].revision) || 1;
      await loadCampus(pendingCampus.id);
      await refreshLedger();
      context.toast("真实校区已创建并同步。");
    } catch (error) {
      if (error.status === 409 || error.status === 422) await refreshConflicts();
      context.toast(error.message);
    }
  });

  if (isConnected()) loadCampus(document.querySelector("[data-campus]")?.value || "").catch((error) => { root.querySelector("[data-sync-status]").textContent = `加载失败：${error.message}`; });
  let pairingInfo = null;
  let pairMode = "usb";
  let disposed = false;

  const renderPairingMode = () => {
    if (!pairingInfo) return;
    const lanEnabled = pairingInfo.allowLan === true;
    const isLan = lanEnabled && pairMode === "lan";
    const qr = isLan ? pairingInfo.lanQrDataUrl : pairingInfo.usbQrDataUrl;
    const payload = isLan ? pairingInfo.lanPayload : pairingInfo.usbPayload;
    const baseUrl = isLan ? pairingInfo.lanBaseUrl : pairingInfo.usbBaseUrl;
    const image = root.querySelector("[data-pair-qr]");
    image.hidden = !qr;
    if (qr) image.src = qr;
    root.querySelector('[data-pair-mode="lan"]').classList.toggle("is-hidden", !lanEnabled);
    root.querySelector("[data-lan-warning]").classList.toggle("is-hidden", !isLan);
    root.querySelector("[data-pair-mode-label]").textContent = isLan
      ? "局域网 HTTPS 直连（证书指纹固定）" : "USB 数据线直连（推荐 · 免 Wi-Fi）";
    root.querySelector("[data-pair-base-url]").textContent = baseUrl || "USB 通道地址暂不可用";
    root.querySelector("[data-pair-fingerprint]").textContent = pairingInfo.fingerprintSha256
      ? `证书指纹：${pairingInfo.fingerprintSha256}` : "";
    const copyButton = root.querySelector("[data-copy-pair]");
    copyButton.disabled = !payload;
    copyButton.textContent = isLan ? "复制局域网配对串" : "复制 USB 配对串";
  };

  const refreshPairing = async () => {
    if (!isConnected() || disposed) return;
    try {
      await health();
      const state = await pairing();
      pairingInfo = state;
      pairMode = "usb";
      const details = root.querySelector("[data-pair-details]");
      details.classList.remove("is-hidden");
      root.querySelector("[data-pair-state]").textContent = `配对码 ${state.pairingCode}`;
      renderPairingMode();
      const requests = root.querySelector("[data-pair-requests]");
      requests.replaceChildren(...state.requests.map((item) => {
        const row = document.createElement("div");
        row.className = "toolbar";
        const name = document.createElement("span");
        name.textContent = item.device_name;
        const approve = document.createElement("button");
        approve.textContent = "批准配对";
        approve.addEventListener("click", async () => {
          try { await approvePairing(item.request_id); await refreshPairing(); }
          catch (error) { context.toast(error.message); }
        });
        const reject = document.createElement("button");
        reject.textContent = "拒绝";
        reject.addEventListener("click", async () => {
          try { await rejectPairing(item.request_id); await refreshPairing(); }
          catch (error) { context.toast(error.message); }
        });
        row.append(name, approve, reject);
        return row;
      }));
      const devices = root.querySelector("[data-pair-devices]");
      const revokedDevices = state.devices.filter((device) => device.revoked);
      const clearRevoked = root.querySelector("[data-clear-revoked]");
      clearRevoked.classList.toggle("is-hidden", revokedDevices.length < 2);
      clearRevoked.onclick = async () => {
        try {
          await Promise.all(revokedDevices.map((device) => deleteRevokedDevice(device.device_id)));
          await refreshPairing();
        } catch (error) { context.toast(error.message); }
      };
      devices.replaceChildren(...state.devices.map((device) => {
        const row = document.createElement("div");
        row.className = "toolbar";
        const name = document.createElement("span");
        name.textContent = `${device.name} / ${device.revoked ? "已吊销" : "已启用"}`;
        row.append(name);
        if (!device.revoked) {
          const revoke = document.createElement("button");
          revoke.textContent = "吊销设备";
          revoke.addEventListener("click", async () => {
            try { await revokeDevice(device.device_id); await refreshPairing(); }
            catch (error) { context.toast(error.message); }
          });
          row.append(revoke);
        } else {
          const remove = document.createElement("button");
          remove.type = "button";
          remove.className = "danger-button";
          remove.textContent = "删除";
          remove.addEventListener("click", async () => {
            try { await deleteRevokedDevice(device.device_id); await refreshPairing(); }
            catch (error) { context.toast(error.message); }
          });
          row.append(remove);
        }
        return row;
      }));
    } catch (error) {
      root.querySelector("[data-pair-state]").textContent = "配对暂不可用";
      if (!disposed) context.toast(error.message);
    }
  };

  root.querySelector("[data-refresh-pair]").addEventListener("click", () => {
    if (!isConnected()) return context.toast("请先连接桌面会话，再刷新配对信息。");
    void refreshPairing();
  });
  refreshLedgerButton.addEventListener("click", () => {
    if (!isConnected()) return context.toast("请先连接桌面会话，再刷新同步账本。");
    refreshLedger().catch((error) => context.toast(error.message));
  });
  root.querySelector("[data-refresh-history]").addEventListener("click", () => {
    if (!isConnected()) return context.toast("请先连接桌面会话，再刷新跨端历史。");
    refreshHistory().catch((error) => context.toast(error.message));
  });
  root.querySelectorAll('[data-pair-mode]').forEach((button) => button.addEventListener("click", () => {
    pairMode = button.dataset.pairMode === "lan" && pairingInfo?.allowLan === true ? "lan" : "usb";
    renderPairingMode();
  }));
  root.querySelector("[data-copy-pair]").addEventListener("click", async () => {
    const payload = pairMode === "lan" ? pairingInfo?.lanPayload : pairingInfo?.usbPayload;
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      context.toast("配对串已复制。");
    } catch {
      const field = document.createElement("textarea");
      field.value = payload;
      field.setAttribute("readonly", "");
      document.body.append(field);
      field.select();
      const copied = document.execCommand("copy");
      field.remove();
      context.toast(copied ? "配对串已复制。" : "复制失败，请尝试扫描二维码。");
    }
  });
  let pairingTimer = 0;
  let pendingSyncRefresh = false;
  const isEditingInside = () => {
    const active = document.activeElement;
    return Boolean(active && root.contains(active) && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName));
  };
  const refreshLive = () => {
    if (disposed || !isConnected()) return;
    void loadCampus(document.querySelector("[data-campus]")?.value || campus.id || "").catch(() => {});
    void refreshLedger().catch(() => {});
    void refreshHistory().catch(() => {});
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
  if (isConnected()) {
    refreshLedger().catch((error) => context.toast(error.message));
    refreshHistory().catch((error) => context.toast(error.message));
    refreshPairing();
    pairingTimer = window.setInterval(() => {
      if (!document.hidden && root.isConnected && isConnected()) refreshPairing();
    }, 3000);
  }
  root.querySelector("[data-open-conflicts]").addEventListener("click", () => refreshConflicts().catch((error) => context.toast(error.message)));
  root.querySelector("[data-campus-nav]").addEventListener("click", () => document.querySelector('[data-view="campus"]')?.click());
  const setImportStep = (step) => root.querySelectorAll("[data-import-steps] li").forEach((item) => { item.dataset.active = String(item.dataset.step === step); });
  root.querySelector("[data-import-run]").addEventListener("click", async () => {
    if (!isConnected()) return context.toast("请先连接桌面会话，再解析课表。");
    let sandbox;
    try { sandbox = (await health()).capabilities?.sandbox; }
    catch (error) { return context.toast(error.message); }
    if (!sandbox || !sandbox.activeBackend || sandbox.activeBackend === "unavailable") {
      return context.toast("课表解析沙箱当前不可用。请检查桌面端 /health 的 capabilities.sandbox、Windows 沙箱策略或 Docker 服务后重试。");
    }
    const file = root.querySelector("[data-import-file]").files[0];
    if (!file) return context.toast("请先选择课表文件。");
    try {
      root.querySelector("[data-import-status]").textContent = "正在上传至沙箱…";
      setImportStep("parse");
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = ""; bytes.forEach((value) => { binary += String.fromCharCode(value); });
      const created = await createRun("sandbox_ingest", campus.id, { filename: file.name, contentBase64: btoa(binary) });
      let current = created.run;
      for (let i = 0; i < 60 && !["awaiting_confirm", "awaiting_handoff", "failed"].includes(current.status); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 80)); current = (await run(current.id)).run;
      }
      const result = current.result || {};
      setImportStep("preview");
      importRun = current;
      root.querySelector("[data-import-status]").textContent = `${label(current.status)} · 可导入 ${result.importable?.length || 0} 条 / 待修正 ${result.needsCorrection?.length || 0} 条 / 冲突 ${result.conflicts?.length || 0} 条`;
      const rows = [...(result.importable || []).map((item) => ({ ...item, importState: "可导入" })),
        ...(result.needsCorrection || []).map((item) => ({ ...item, importState: "待修正" })),
        ...(result.conflicts || []).map((item) => ({ ...item, importState: "冲突" }))];
      root.querySelector("[data-import-results]").innerHTML = rows.map((item) => `<div class="status-line"><span class="tag">${escapeHtml(item.importState)}</span>第 ${escapeHtml(item.sourceRow)} 行 / ${escapeHtml(item.course?.title || item.title || "待核对")}</div>`).join("") || "<div class=empty>未解析到课表记录。</div>";
      root.querySelector("[data-import-confirm]").disabled = current.status !== "awaiting_confirm" || !(result.proposals || []).length;
    } catch (error) { context.toast(error.message); }
  });
  root.querySelector("[data-import-confirm]").addEventListener("click", async () => {
    if (!importRun) return;
    try {
      const snapshot = await sync();
      const catalog = snapshot.entities?.find((item) => item.entityType === "course_catalog" && item.entityId === campus.id);
      const done = await patchRun(importRun.id, {
        expectedRevision: importRun.revision, action: "confirm", proposalIds: (importRun.result.proposals || []).map((item) => item.proposalId),
        expectedRevisions: { course_catalog: catalog?.revision || 0 },
      });
      importRun = done.run;
      root.querySelector("[data-import-status]").textContent = `导入${label(done.run.status)}`;
      setImportStep("confirm");
      root.querySelector("[data-import-confirm]").disabled = true;
      await loadCampus(campus.id);
    } catch (error) { context.toast(error.message); }
  });
  return () => {
    disposed = true;
    window.clearInterval(pairingTimer);
    window.removeEventListener("slotgrid:v2-sync", onV2Sync);
    root.removeEventListener("focusout", onFocusOut);
  };
}
