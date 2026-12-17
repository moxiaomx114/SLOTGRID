import { generateBuildingStyle, historyV2, horizonMatrix, isConnected, pushSync, rollbackHistoryV2, sync } from "../api.js";
import { drawIsoBuilding, renderIso, svgElement } from "../lib/iso_renderer.js";

const KINDS = ["teaching", "dorm", "library", "canteen", "depot"];
const KIND_LABELS = { teaching: "教学楼", dorm: "宿舍", library: "图书馆", canteen: "食堂", depot: "服务点" };
const KIND_COLORS = { teaching: "#b86d35", dorm: "#57778a", library: "#665d81", canteen: "#9a7439", depot: "#526c5d" };
const EDGE_ATTRS = ["normal", "stairs", "blocked"];

export function renderCampusTopology(root, context) {
  root.className = "view topology-view";
  root.innerHTML = `
    <header class="view-header"><div><span class="eyebrow">L3 / CAMPUS TOPOLOGY</span><h1>校园拓扑编辑器</h1></div><div class="toolbar"><span class="tag" data-topology-status>读取校区</span><button type="button" data-topology-undo title="撤回上一步 (Ctrl+Z)" disabled>↶ 撤回</button><button type="button" data-topology-history-toggle aria-expanded="false">历史版本</button><button type="button" class="signal-button" data-topology-save>保存校区</button></div></header>
    <section class="panel stack is-hidden" data-topology-history-panel><div class="panel-title"><div><span class="eyebrow">// CAMPUS HISTORY</span><h2>校区历史版本（最近 20 步）</h2></div><div class="toolbar"><button type="button" data-topology-history-refresh>刷新历史</button><button type="button" data-topology-history-close>关闭</button></div></div><div class="stack" data-topology-history-list><div class="empty">点击历史版本加载变更记录。</div></div></section>
    <section class="topology-layout"><div class="stack">
      <section class="panel stack"><div class="panel-title"><h2>校园地图</h2><span class="tag" data-map-count>0 个节点</span></div>
        <div class="toolbar topology-map-tools"><div class="toolbar topology-view-toggle" role="group" aria-label="地图视图"><button type="button" data-map-mode="iso" aria-pressed="true">2.5D 全校等距</button><button type="button" data-map-mode="flat" aria-pressed="false">2D 工程平面</button></div><button type="button" data-map-zoom="in" aria-label="放大地图">+</button><button type="button" data-map-zoom="out" aria-label="缩小地图">−</button><button type="button" data-map-zoom="reset">重置视野</button><span class="topology-coordinates" data-map-coordinates>校园基准坐标</span></div>
        <div class="toolbar topology-layers"><label><input type="radio" name="heat-layer" value="none" checked>无图层</label><label><input type="radio" name="heat-layer" value="tasks">排程负荷</label><label><input type="radio" name="heat-layer" value="commute">通勤瓶颈</label><label><input type="radio" name="heat-layer" value="courses">课程驻留</label></div>
        <div class="map-canvas topology-map" data-topology-map><div class="empty">连接桌面服务后加载 V2 校区。</div></div>
        <div class="topology-legend" data-map-legend>拖动建筑校准位置，滚轮缩放，拖动空白区域平移</div>
      </section>
      <section class="panel stack"><div class="panel-title"><div><span class="eyebrow">DIRECT ROUTES</span><h2>通勤路段</h2></div><button type="button" data-add-edge>新增路段</button></div><div class="topology-edge-list" data-edge-list></div></section>
      <section class="panel stack topology-workshop"><div class="panel-title"><div><span class="eyebrow">BUILDING MODELS</span><h2>建筑预设与造型工坊</h2></div><span class="tag">连接校园拓扑实时预览</span></div>
        <div class="topology-workshop-grid"><section class="topology-subpanel stack"><div class="panel-title"><h3>建筑预设</h3><button type="button" data-add-preset>新增预设</button></div><div class="topology-preset-list" data-preset-list></div></section>
        <section class="topology-subpanel stack"><div class="panel-title"><h3>智能造型工坊</h3><span class="tag">2.5D 蓝图</span></div><div class="field"><label for="style-description">建筑描述</label><textarea id="style-description" data-style-description placeholder="带双侧翼和连廊的穹顶天文台"></textarea></div><div class="grid-2"><label class="field"><span>生成模式</span><select data-style-mode><option value="match_existing">匹配现有风格</option><option value="custom">自定义</option></select></label><div class="grid-4 topology-style-fields"><label class="field"><span>描边</span><input data-style-stroke value="1.2" type="number" step="0.1" min="0.2" max="3"></label><label class="field"><span>阴影</span><input data-style-shadow value="4" type="number" step="0.5" min="0" max="12"></label><label class="field"><span>窗格</span><input data-style-windows value="0.8" type="number" step="0.1" min="0" max="2"></label><label class="field"><span>色调</span><input data-style-tint value="" placeholder="#RRGGBB"></label></div></div><div class="toolbar"><button type="button" class="signal-button" data-generate-style>生成并应用到选中建筑</button><input data-preset-name placeholder="预设名称"><button type="button" data-save-style>同步蓝图与校区</button></div><div class="map-canvas topology-blueprint" data-workshop-map></div><div class="status-line" data-style-status>选择建筑后生成造型，蓝图将显示在全校地图中。</div></section></div>
      </section>
    </div>
    <aside class="panel stack topology-inspector"><div class="panel-title"><div><span class="eyebrow">NODE RECORD</span><h2>建筑属性</h2></div><button type="button" data-add-node>新增建筑</button></div>
      <div class="field"><label for="topology-name">名称</label><input id="topology-name" data-node-field="name"></div><div class="field"><label for="topology-aliases">别名 / 逗号分隔</label><input id="topology-aliases" data-node-field="aliases"></div>
      <div class="grid-2"><label class="field"><span>分类</span><select data-node-field="kind">${KINDS.map((kind) => `<option value="${kind}">${KIND_LABELS[kind]}</option>`).join("")}</select></label><label class="field"><span>代码</span><input data-node-field="code"></label></div>
      <div class="grid-2"><label class="field"><span>X 坐标</span><input data-node-field="x" type="number" step="0.5"></label><label class="field"><span>Y 坐标</span><input data-node-field="y" type="number" step="0.5"></label></div>
      <div class="toolbar"><button type="button" class="danger-button" data-delete-node>删除此建筑</button><span class="status-line" data-selected-label>未选择建筑</span></div>
      <div class="status-line" data-layer-metrics>选择图层查看本周聚合</div><section class="topology-detail stack"><h3 data-detail-heading>建筑详情</h3><div class="topology-course-list" data-course-list>选择建筑查看本周课程。</div></section><section class="topology-detail stack"><h3>直达相邻路段</h3><div class="topology-adjacency-list" data-adjacency-list>选择建筑查看相邻路段。</div></section>
    </aside></section>`;

  const mapHost = root.querySelector("[data-topology-map]");
  const nodeFormFields = root.querySelectorAll("[data-node-field]");
  const workshopHost = root.querySelector("[data-workshop-map]");
  const presetsHost = root.querySelector("[data-preset-list]");
  const statusTag = root.querySelector("[data-topology-status]");
  const undoButton = root.querySelector("[data-topology-undo]");
  const historyToggle = root.querySelector("[data-topology-history-toggle]");
  const historyPanel = root.querySelector("[data-topology-history-panel]");
  const historyList = root.querySelector("[data-topology-history-list]");
  let campus = null;
  let revision = 0;
  let selectedNodeId = "";
  let selectedEdgeId = "";
  let focusNodeId = "";
  let matrix = null;
  let layer = "none";
  let mapMode = "iso";
  let panX = 0;
  let panY = 0;
  let zoom = 1;
  let generated = null;
  let generatedForNodeId = "";
  let isHydrating = false;
  let isDragging = false;
  let isSaving = false;
  let dirtyWhileSaving = false;
  let pendingRemoteReload = false;
  let autoSaveTimer = 0;
  let historyDrawerOpen = false;
  let latestRollbackId = "";
  let disposed = false;

  const isEditingInside = () => {
    const active = document.activeElement;
    return Boolean(active && root.contains(active) && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName));
  };

  const campusId = () => document.querySelector("[data-campus]")?.value || "";
  const nodeMap = () => new Map((campus?.nodes || []).map((node) => [node.id, node]));
  const selectedNode = () => campus?.nodes.find((node) => node.id === selectedNodeId) || null;
  const nodeForPlace = (place) => campus?.nodes.find((node) => node.id === place || node.name === place
    || node.code === place || node.aliases?.includes(place))?.id;
  const activeNode = () => campus?.nodes.find((node) => node.id === focusNodeId) || selectedNode();
  const matrixForCourse = (block) => block.nodeId || nodeForPlace(block.place || block.placeName);

  function layerData() {
    const taskMinutes = new Map();
    const courseCounts = new Map();
    const routeCounts = new Map();
    const today = localDate();
    const taskWindowEnd = addDays(today, 6);
    const weekStart = monday(today);
    const weekEnd = addDays(weekStart, 6);
    for (const day of matrix?.items || []) {
      const inWeek = day.date >= weekStart && day.date <= weekEnd;
      const inTaskWindow = day.date >= today && day.date <= taskWindowEnd;
      const courses = inWeek ? day.blocks.filter((block) => block.kind === "course") : [];
      for (const block of day.blocks) {
        const id = block.nodeId || nodeForPlace(block.place || block.placeName);
        if (!id) continue;
        if (block.kind === "task" && inTaskWindow) taskMinutes.set(id, (taskMinutes.get(id) || 0) + block.endMin - block.startMin);
        if (block.kind === "course" && inWeek) courseCounts.set(id, (courseCounts.get(id) || 0) + 1);
      }
      for (let index = 0; index < courses.length - 1; index += 1) {
        const from = matrixForCourse(courses[index]);
        const to = matrixForCourse(courses[index + 1]);
        if (from && to && from !== to) {
          const key = [from, to].sort().join("|");
          routeCounts.set(key, (routeCounts.get(key) || 0) + 1);
        }
      }
    }
    return { taskMinutes, courseCounts, routeCounts };
  }

  function mapGeometry() {
    const nodes = campus?.nodes || [];
    const minX = Math.min(...nodes.map((node) => Number(node.x) || 0));
    const maxX = Math.max(...nodes.map((node) => Number(node.x) || 0));
    const minY = Math.min(...nodes.map((node) => Number(node.y) || 0));
    const maxY = Math.max(...nodes.map((node) => Number(node.y) || 0));
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    const unit = Math.min(4, 850 / Math.max(1, maxX - minX + maxY - minY));
    const project = mapMode === "iso"
      ? (x, y, z = 0) => [(x - centerX) * unit, (y - centerY - z) * unit]
      : (x, y, z = 0) => [(x - centerX) * unit, (y - centerY - z) * unit];
    return { unit, project, bounds: { minX, maxX, minY, maxY, centerX, centerY } };
  }

  function isoBuildingProject(node, project, unit) {
    const nodeX = Number(node.x) || 0;
    const nodeY = Number(node.y) || 0;
    const [anchorX, anchorY] = project(nodeX, nodeY, 0);
    return (vx, vy, vz = 0) => {
      const dx = vx - nodeX;
      const dy = vy - nodeY;
      return [anchorX + (dx - dy) * unit, anchorY + ((dx + dy) / 2 - vz) * unit];
    };
  }

  function edgePath(edge, byId, project, flat) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) return [];
    const [x1, y1] = project(Number(from.x) || 0, Number(from.y) || 0);
    const [x2, y2] = project(Number(to.x) || 0, Number(to.y) || 0);
    if (flat) {
      const dx = Number(to.x) - Number(from.x);
      const dy = Number(to.y) - Number(from.y);
      const bend = Math.min(Math.abs(dx), Math.abs(dy)) * 0.45;
      const corner = Math.abs(dx) > Math.abs(dy)
        ? project(Number(from.x) + Math.sign(dx || 1) * bend, Number(to.y))
        : project(Number(to.x), Number(from.y) + Math.sign(dy || 1) * bend);
      return [[x1, y1], corner, [x2, y2]];
    }
    return [[x1, y1], [x2, y2]];
  }

  function edgeMidpoint(points) {
    const lengths = points.slice(1).map((point, index) => Math.hypot(point[0] - points[index][0], point[1] - points[index][1]));
    let remaining = lengths.reduce((sum, value) => sum + value, 0) / 2;
    for (let index = 0; index < lengths.length; index += 1) {
      if (remaining <= lengths[index]) {
        const amount = remaining / (lengths[index] || 1);
        return [points[index][0] + (points[index + 1][0] - points[index][0]) * amount,
          points[index][1] + (points[index + 1][1] - points[index][1]) * amount];
      }
      remaining -= lengths[index];
    }
    return points[0] || [0, 0];
  }

  function appendPath(group, points, attrs) {
    const path = svgElement("path", { d: `M ${points.map((point) => point.join(" ")).join(" L ")}`,
      fill: "none", "stroke-linecap": "round", "stroke-linejoin": "round", ...attrs });
    group.append(path);
    return path;
  }

  function appendRoads(svg, byId, project, values) {
    const roads = svgElement("g", { class: "topology-roads" });
    const labelBoxes = [];
    for (const edge of campus.edges || []) {
      const points = edgePath(edge, byId, project, mapMode === "flat");
      if (points.length < 2) continue;
      const key = [edge.from, edge.to].sort().join("|");
      const visits = values.routeCounts.get(key) || 0;
      const minutes = Math.max(Number(edge.walkMin) || 0, Number(edge.bikeMin) || 0);
      const intensity = Math.min(1, Math.max(minutes / 30, visits / 5));
      const hot = layer === "commute" ? intensity : 0;
      const focus = focusNodeId && [edge.from, edge.to].includes(focusNodeId);
      const road = svgElement("g", { class: `topology-road${edge.id === selectedEdgeId ? " is-selected" : ""}${focus ? " is-related" : ""}${hot > 0.08 ? " is-hot" : ""}${edge.attr === "blocked" ? " is-blocked" : edge.attr === "stairs" ? " is-stairs" : ""}` });
      road.dataset.edgeId = edge.id;
      appendPath(road, points, { class: "topology-road-bed", stroke: "#aaa895", "stroke-width": 10 });
      appendPath(road, points, { class: "topology-road-surface", stroke: "#eee5d1", "stroke-width": 6 + hot * 4 });
      appendPath(road, points, { class: "topology-road-center", stroke: hot ? "#bd5337" : edge.attr === "blocked" ? "#bf493d" : "#797970",
        "stroke-width": edge.id === selectedEdgeId || focus ? 2.3 : 1.2, "stroke-dasharray": edge.attr === "blocked" ? "3 2" : edge.attr === "stairs" ? "1 2" : "6 5" });
      appendPath(road, points, { class: "topology-road-hit", stroke: "transparent", "stroke-width": 22, tabindex: 0, role: "button",
        "aria-label": `${byId.get(edge.from)?.name} 至 ${byId.get(edge.to)?.name}，步行 ${formatDuration(edge.walkMin)} 分钟` });
      road.addEventListener("click", () => { selectedEdgeId = edge.id; selectedNodeId = ""; focusNodeId = ""; renderMap(); renderInspector(); });
      road.querySelector(".topology-road-hit").addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); road.dispatchEvent(new MouseEvent("click")); }
      });
      const [mx, my] = edgeMidpoint(points);
      const dx = points.at(-1)[0] - points[0][0];
      const dy = points.at(-1)[1] - points[0][1];
      const length = Math.hypot(dx, dy) || 1;
      let labelX = mx - dy / length * 11;
      let labelY = my + dx / length * 11;
      let tries = 0;
      while (labelBoxes.some(([x, y]) => Math.hypot(labelX - x, labelY - y) < 34) && tries < 4) {
        labelX += dy / length * 11;
        labelY -= dx / length * 11;
        tries += 1;
      }
      labelBoxes.push([labelX, labelY]);
      const badge = svgElement("g", { class: `topology-road-badge${edge.id === selectedEdgeId ? " is-selected" : ""}`, transform: `translate(${labelX} ${labelY})` });
      badge.append(svgElement("rect", { x: -22, y: -8, width: 44, height: 16, rx: 3 }));
      const label = svgElement("text", { y: 3, "text-anchor": "middle" });
      label.textContent = `${formatDuration(edge.walkMin)}分`;
      badge.append(label);
      road.append(badge);
      const bike = svgElement("text", { x: labelX, y: labelY + 22, "text-anchor": "middle", class: "topology-road-bike" });
      bike.textContent = `骑 ${formatDuration(edge.bikeMin)}分`;
      bike.setAttribute("visibility", focus || edge.id === selectedEdgeId ? "visible" : "hidden");
      road.append(bike);
      road.addEventListener("pointerenter", () => bike.setAttribute("visibility", "visible"));
      road.addEventListener("pointerleave", () => {
        if (edge.id !== selectedEdgeId && !(focusNodeId && [edge.from, edge.to].includes(focusNodeId))) bike.setAttribute("visibility", "hidden");
      });
      roads.append(road);
    }
    svg.append(roads);
  }

  function drawFlatBuilding(group, node, x, y, count, value, maximum, active) {
    const width = Math.max(28, (Number(node.w) || 10) * 2.8);
    const depth = Math.max(22, (Number(node.d) || 8) * 2.8);
    const color = KIND_COLORS[node.kind] || KIND_COLORS.teaching;
    group.append(svgElement("path", { d: `M ${x - width / 2 + 6} ${y - depth / 2} H ${x + width / 2} V ${y + depth / 2 - 6} H ${x - width / 2} V ${y - depth / 2 + 6} Z`,
      class: "topology-flat-footprint", fill: color, "fill-opacity": value ? 0.23 + 0.67 * value / maximum : 0.16, stroke: color }));
    group.append(svgElement("path", { d: `M ${x - width / 2 + 6} ${y - depth / 2} H ${x + width / 2}`, stroke: color, "stroke-width": 4 }));
    const code = svgElement("text", { x, y: y + 4, "text-anchor": "middle", class: "topology-flat-code" });
    code.textContent = node.code || "—";
    group.append(code);
    const label = svgElement("text", { x, y: y + depth / 2 + 15, "text-anchor": "middle", class: "topology-flat-name" });
    label.textContent = node.name;
    group.append(label);
    if (count > 0) {
      const badge = svgElement("g", { class: "topology-course-badge", transform: `translate(${x + width / 2 - 4} ${y - depth / 2 + 3})` });
      badge.append(svgElement("rect", { x: -15, y: -7, width: 31, height: 15, rx: 2 }));
      const text = svgElement("text", { y: 3, "text-anchor": "middle" }); text.textContent = `${count}课`; badge.append(text); group.append(badge);
    }
    if (active) group.classList.add("is-focused");
  }

  function appendNameplate(svg, node, anchor, palette, occupied) {
    const name = String(node.name || "");
    const code = String(node.code || node.kind || "");
    const width = Math.max(90, Array.from(name).reduce((sum, character) => sum + (character.charCodeAt(0) > 255 ? 14 : 8), 0)
      + Array.from(code).reduce((sum, character) => sum + (character.charCodeAt(0) > 255 ? 8 : 6), 0) + 34);
    const height = 30;
    const candidates = [[anchor[0] - width / 2, anchor[1] - 20], [anchor[0] + 24, anchor[1] - 15],
      [anchor[0] - width - 24, anchor[1] - 15], [anchor[0] - width / 2, anchor[1] + 20]];
    const position = candidates.find(([x, y]) => !occupied.some(([left, top, right, bottom]) =>
      x < right && x + width > left && y < bottom && y + height > top)) || candidates[0];
    occupied.push([position[0] - 2, position[1] - 2, position[0] + width + 2, position[1] + height + 2]);
    const plate = svgElement("g", { class: "topology-nameplate" });
    plate.append(svgElement("path", { d: `M ${anchor[0]} ${anchor[1]} L ${position[0] + width / 2} ${position[1] + height / 2}`, class: "topology-nameplate-leader" }));
    plate.append(svgElement("rect", { x: position[0], y: position[1], width, height, rx: 2, class: "topology-nameplate-bg" }));
    plate.append(svgElement("rect", { x: position[0], y: position[1], width: 4, height, fill: palette.band }));
    const title = svgElement("text", { x: position[0] + 11, y: position[1] + 13, class: "topology-nameplate-title" }); title.textContent = name;
    const meta = svgElement("text", { x: position[0] + 11, y: position[1] + 24, class: "topology-nameplate-meta" }); meta.textContent = `${code}  /  ${KIND_LABELS[node.kind] || node.kind}`;
    plate.append(title, meta);
    svg.append(plate);
  }

  function setFocusClasses() {
    const id = focusNodeId || selectedNodeId;
    const related = new Set((campus?.edges || []).filter((edge) => edge.from === id || edge.to === id).flatMap((edge) => [edge.from, edge.to]));
    for (const element of mapHost.querySelectorAll("[data-node-id]")) {
      element.classList.toggle("is-related", related.has(element.dataset.nodeId) && element.dataset.nodeId !== id);
      element.classList.toggle("is-focused", element.dataset.nodeId === id);
    }
    for (const road of mapHost.querySelectorAll("[data-edge-id]")) {
      const edge = campus?.edges.find((item) => item.id === road.dataset.edgeId);
      road.classList.toggle("is-related", Boolean(edge && id && (edge.from === id || edge.to === id)));
    }
    renderTacticalStrip();
  }

  function renderTacticalStrip() {
    const strip = mapHost.querySelector("[data-tactical-strip]");
    const node = activeNode();
    if (!strip) return;
    if (!node) { strip.textContent = "悬停建筑查看相邻路段与本周课程"; return; }
    const neighbors = (campus?.edges || []).filter((edge) => edge.from === node.id || edge.to === node.id);
    strip.replaceChildren();
    const title = document.createElement("strong");
    title.textContent = `${node.name}  /  ${KIND_LABELS[node.kind] || node.kind}  /  ${node.code || "—"}`;
    const detail = document.createElement("span");
    detail.textContent = `${layerData().courseCounts.get(node.id) || 0} 节本周课程 · 开放 ${node.open || "未设置"} · 排队 ${node.peakQueue || "未设置"}`;
    strip.append(title, detail);
    for (const edge of neighbors.slice(0, 3)) {
      const target = nodeMap().get(edge.from === node.id ? edge.to : edge.from);
      const item = document.createElement("span");
      item.textContent = `${target?.name || "相邻建筑"}  步行 ${formatDuration(edge.walkMin)}分  /  骑行 ${formatDuration(edge.bikeMin)}分`;
      strip.append(item);
    }
  }

  function renderMap() {
    if (!campus?.nodes?.length) {
      mapHost.replaceChildren(Object.assign(document.createElement("div"), { className: "empty", textContent: "服务端尚无校区，请在同步工坊新建 V2 校区。" }));
      return;
    }
    const svg = svgElement("svg", { class: `topology-svg ${mapMode === "iso" ? "is-iso" : "is-flat"}`,
      viewBox: "-580 -410 1160 820", role: "img", "aria-label": "可拖动编辑的全校校园地图" });
    const geometry = mapGeometry();
    const { project, unit } = geometry;
    const byId = nodeMap();
    const values = layerData();
    const activeValues = layer === "tasks" ? values.taskMinutes.values()
      : layer === "courses" ? values.courseCounts.values() : values.routeCounts.values();
    const maximum = Math.max(1, ...activeValues);
    const defs = svgElement("defs");
    const pattern = svgElement("pattern", { id: "topology-grid", width: 24, height: 24, patternUnits: "userSpaceOnUse" });
    pattern.append(svgElement("path", { d: "M 24 0 H 0 V 24",
      fill: "none", stroke: "#8a9181", "stroke-opacity": ".3", "stroke-width": ".55" }));
    defs.append(pattern);
    const plate = svgElement("path", { d: "M -535 -345 H 535 V 345 H -535 Z",
      fill: "url(#topology-grid)", stroke: "#8c9186", "stroke-width": 1 });
    svg.append(defs, plate);
    const grid = svgElement("g", { class: "topology-grid-labels", "aria-hidden": "true" });
    const north = svgElement("g", { class: "topology-north", transform: "translate(485 -328)" });
    north.append(svgElement("path", { d: "M 0 24 L 0 0 M 0 0 L -5 9 M 0 0 L 5 9", fill: "none", stroke: "currentColor", "stroke-width": 1.5 }));
    const northText = svgElement("text", { y: 37, "text-anchor": "middle" }); northText.textContent = "北"; north.append(northText); grid.append(north); svg.append(grid);

    const viewport = svgElement("g", { class: "topology-viewport" });
    viewport.setAttribute("transform", `translate(${panX} ${panY}) translate(0 0) scale(${zoom})`);
    const mapContent = svgElement("g", { class: "topology-content" });
    viewport.append(mapContent);
    svg.append(viewport);
    appendRoads(mapContent, byId, project, values);
    const occupied = [];
    const nodeOrder = [...campus.nodes].sort((left, right) =>
      ((Number(left.y) || 0) - (Number(right.y) || 0)) || ((Number(left.x) || 0) - (Number(right.x) || 0)));
    if (mapMode === "iso") {
      for (const node of nodeOrder) {
        const foot = project(Number(node.x) || 0, Number(node.y) || 0);
        const reach = ((Number(node.w) || 10) + (Number(node.d) || 8)) * unit;
        occupied.push([foot[0] - reach * 1.6, foot[1] - reach - ((Number(node.h) || 9) * unit),
          foot[0] + reach * 1.6, foot[1] + reach]);
      }
    }
    for (const node of nodeOrder) {
      const group = svgElement("g", { class: `topology-building${node.id === selectedNodeId ? " is-selected" : ""}`,
        tabindex: 0, role: "button", "aria-label": `${node.name}，${KIND_LABELS[node.kind] || node.kind}，拖动以调整位置` });
      group.dataset.nodeId = node.id;
      const nodeGroup = svgElement("g", { class: "topology-building-model" });
      const taskValue = values.taskMinutes.get(node.id) || 0;
      const courseCount = values.courseCounts.get(node.id) || 0;
      const heatValue = layer === "tasks" ? taskValue / maximum : layer === "courses" ? courseCount / maximum : 0;
      let isoRendered = null;
      if (mapMode === "iso") {
        isoRendered = drawIsoBuilding(nodeGroup, { ...node,
          visualStyle: { ...campus.visualStyle, ...node.visualStyle } },
        { project: isoBuildingProject(node, project, unit), scale: unit, selected: node.id === selectedNodeId || node.id === focusNodeId, heat: heatValue, courseCount });
      } else {
        const [cx, cy] = project(Number(node.x) || 0, Number(node.y) || 0);
        drawFlatBuilding(nodeGroup, node, cx, cy, courseCount, heatValue, maximum, node.id === selectedNodeId || node.id === focusNodeId);
        const safeWidth = Math.max(28, (Number(node.w) || 10) * 2.8);
        const safeDepth = Math.max(22, (Number(node.d) || 8) * 2.8);
        occupied.push([cx - safeWidth, cy - safeDepth, cx + safeWidth, cy + safeDepth + 24]);
      }
      group.append(nodeGroup);
      group.addEventListener("pointerenter", () => { focusNodeId = node.id; setFocusClasses(); });
      group.addEventListener("pointerleave", () => { if (focusNodeId === node.id) { focusNodeId = ""; setFocusClasses(); } });
      group.addEventListener("click", (event) => {
        if (event.target.closest?.(".topology-road-badge")) return;
        selectedNodeId = node.id; selectedEdgeId = ""; focusNodeId = node.id; renderMap(); renderInspector();
      });
      group.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); group.dispatchEvent(new MouseEvent("click")); } });
      group.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 || event.target.closest?.(".topology-road-badge")) return;
        event.preventDefault(); event.stopPropagation();
        selectedNodeId = node.id; selectedEdgeId = ""; focusNodeId = node.id;
        isDragging = true;
        const origNodeX = Number(node.x) || 0;
        const origNodeY = Number(node.y) || 0;
        const [initialX, initialY] = project(origNodeX, origNodeY);
        const downPoint = svg.createSVGPoint(); downPoint.x = event.clientX; downPoint.y = event.clientY;
        const downLocal = downPoint.matrixTransform(svg.getScreenCTM().inverse());
        const startProjX = (downLocal.x - panX) / zoom;
        const startProjY = (downLocal.y - panY) / zoom;
        let moved = false;
        group.setPointerCapture(event.pointerId);
        const move = (moveEvent) => {
          const rootPoint = svg.createSVGPoint(); rootPoint.x = moveEvent.clientX; rootPoint.y = moveEvent.clientY;
          const local = rootPoint.matrixTransform(svg.getScreenCTM().inverse());
          const deltaX = (local.x - panX) / zoom - startProjX;
          const deltaY = (local.y - panY) / zoom - startProjY;
          if (!moved && Math.hypot(deltaX, deltaY) < 2) return;
          moved = true;
          node.x = Math.round((origNodeX + deltaX / unit) * 2) / 2;
          node.y = Math.round((origNodeY + deltaY / unit) * 2) / 2;
          const [nextX, nextY] = project(node.x, node.y);
          group.setAttribute("transform", `translate(${nextX - initialX} ${nextY - initialY})`);
          const xField = root.querySelector("[data-node-field='x']");
          const yField = root.querySelector("[data-node-field='y']");
          if (selectedNode()?.id === node.id) { xField.value = node.x; yField.value = node.y; }
        };
        const finish = () => {
          isDragging = false;
          group.removeEventListener("pointermove", move); group.removeEventListener("pointerup", finish); group.removeEventListener("pointercancel", finish);
          renderMap(); renderInspector();
          if (moved) scheduleAutoSave();
          else if (pendingRemoteReload && !isSaving && autoSaveTimer === 0 && !isEditingInside()) {
            pendingRemoteReload = false;
            void load();
          }
        };
        group.addEventListener("pointermove", move); group.addEventListener("pointerup", finish); group.addEventListener("pointercancel", finish);
      });
      mapContent.append(group);
      if (mapMode === "iso") {
        const top = isoRendered?.top || project(Number(node.x) || 0, Number(node.y) || 0, (Number(node.h) || 9) + 2);
        const palette = isoRendered?.palette || { band: KIND_COLORS[node.kind] || KIND_COLORS.teaching };
        appendNameplate(mapContent, node, [top[0], top[1] - 3], palette, occupied);
      }
    }
    const allProjected = campus.nodes.flatMap((node) => {
      const origin = project(Number(node.x) || 0, Number(node.y) || 0);
      const size = (Number(node.w) || 10) + (Number(node.d) || 8);
      return [[origin[0] - size * unit * 1.4, origin[1] - ((Number(node.h) || 9) + size * 0.6) * unit],
        [origin[0] + size * unit * 1.4, origin[1] + size * unit * 0.8 + 44]];
    });
    for (const [x1, y1, x2, y2] of occupied) allProjected.push([x1, y1], [x2, y2]);
    const paddingX = mapMode === "iso" ? 110 : 72;
    const paddingY = mapMode === "iso" ? 80 : 60;
    let left = Math.min(...allProjected.map((point) => point[0] - paddingX));
    let right = Math.max(...allProjected.map((point) => point[0] + paddingX));
    let top = Math.min(...allProjected.map((point) => point[1] - paddingY));
    let bottom = Math.max(...allProjected.map((point) => point[1] + paddingY));
    if (right - left < 620) {
      const midX = (left + right) / 2;
      left = midX - 310;
      right = midX + 310;
    }
    if (bottom - top < 400) {
      const midY = (top + bottom) / 2;
      top = midY - 200;
      bottom = midY + 200;
    }
    const plateLeft = left + 20;
    const plateRight = right - 20;
    const plateTop = top + 20;
    const plateBottom = bottom - 20;
    plate.setAttribute("d", mapMode === "iso"
      ? `M ${plateLeft} ${plateTop + 22} L ${plateLeft + 22} ${plateTop} H ${plateRight - 22} L ${plateRight} ${plateTop + 22} V ${plateBottom - 22} L ${plateRight - 22} ${plateBottom} H ${plateLeft + 22} L ${plateLeft} ${plateBottom - 22} Z`
      : `M ${plateLeft} ${plateTop} H ${plateRight} V ${plateBottom} H ${plateLeft} Z`);
    const tickStart = Math.ceil((plateLeft + 50) / 100) * 100;
    const tickEnd = Math.floor((plateRight - 50) / 100) * 100;
    for (let coordinate = tickStart; coordinate <= tickEnd; coordinate += 100) {
      const tick = svgElement("text", { x: coordinate, y: plateBottom - 8 });
      tick.textContent = `${coordinate}`;
      grid.append(tick);
      grid.append(svgElement("path", { d: `M ${coordinate} ${plateBottom - 16} v 8`, stroke: "currentColor", "stroke-width": ".6" }));
    }
    north.setAttribute("transform", `translate(${right - 36} ${top + 28})`);
    svg.setAttribute("viewBox", `${left} ${top} ${right - left} ${bottom - top}`);
    mapHost.replaceChildren(svg);
    const strip = document.createElement("div"); strip.className = "topology-tactical-strip"; strip.dataset.tacticalStrip = "";
    mapHost.append(strip);
    root.querySelector("[data-map-count]").textContent = `${campus.nodes.length} 栋建筑 / ${(campus.edges || []).length} 条路段`;
    root.querySelector("[data-map-coordinates]").textContent = `图幅比例 ${unit.toFixed(2)} · 标示为通勤耗时(分)`;
    root.querySelector("[data-layer-metrics]").textContent = layer === "none" ? "地图已叠加本周课表节数，可切换图层查看负荷与通勤瓶颈。"
      : `${layer === "tasks" ? "近 7 天排程分钟" : layer === "courses" ? "本周课程节数" : "跨楼路段使用频次"} 已叠加至校园地图。`;
    root.querySelector("[data-map-legend]").textContent = mapMode === "iso"
      ? "正北朝上 1:1 布局 · 建筑按南北深度排序 · 拖动建筑校准 · 滚轮缩放 · 拖动空白区域平移"
      : "平面轮廓按功能分类 · 拖动建筑校准 · 滚轮缩放 · 拖动空白区域平移";
    setFocusClasses();
    wireViewport(svg, viewport);
  }

  function wireViewport(svg, viewport) {
    const pointAt = (event) => {
      const point = svg.createSVGPoint(); point.x = event.clientX; point.y = event.clientY;
      return point.matrixTransform(svg.getScreenCTM().inverse());
    };
    svg.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || event.target.closest(".topology-building,.topology-road,.topology-road-badge,.topology-nameplate")) return;
      const start = pointAt(event);
      const originX = panX; const originY = panY;
      svg.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        const current = pointAt(moveEvent);
        panX = originX + current.x - start.x; panY = originY + current.y - start.y;
        viewport.setAttribute("transform", `translate(${panX} ${panY}) scale(${zoom})`);
      };
      const finish = () => { svg.removeEventListener("pointermove", move); svg.removeEventListener("pointerup", finish); svg.removeEventListener("pointercancel", finish); };
      svg.addEventListener("pointermove", move); svg.addEventListener("pointerup", finish); svg.addEventListener("pointercancel", finish);
    });
    svg.addEventListener("wheel", (event) => {
      event.preventDefault();
      const cursor = pointAt(event);
      const next = Math.max(0.55, Math.min(2.5, zoom * (event.deltaY < 0 ? 1.12 : 0.89)));
      const contentX = (cursor.x - panX) / zoom;
      const contentY = (cursor.y - panY) / zoom;
      panX = cursor.x - contentX * next; panY = cursor.y - contentY * next; zoom = next;
      viewport.setAttribute("transform", `translate(${panX} ${panY}) scale(${zoom})`);
    }, { passive: false });
  }

  function renderInspector() {
    const node = selectedNode();
    root.querySelector("[data-selected-label]").textContent = node?.name || (selectedEdgeId ? "已选择路段" : "未选择建筑");
    for (const field of nodeFormFields) {
      field.disabled = !node;
      field.value = node ? (field.dataset.nodeField === "aliases" ? (node.aliases || []).join(", ") : node[field.dataset.nodeField] ?? "") : "";
    }
    root.querySelector("[data-delete-node]").disabled = !node;
    root.querySelector("[data-detail-heading]").textContent = node ? `${node.name} / 本周课程` : "建筑详情";
    const courses = (matrix?.items || []).filter((day) => day.date >= monday(localDate()) && day.date <= addDays(monday(localDate()), 6))
      .flatMap((day) => day.blocks.filter((block) => block.kind === "course" && matrixForCourse(block) === node?.id)
        .map((block) => ({ ...block, date: day.date })));
    const courseHost = root.querySelector("[data-course-list]"); courseHost.replaceChildren();
    if (!node) courseHost.textContent = "选择建筑查看本周课程。";
    else if (!courses.length) courseHost.textContent = "本周没有安排课程。";
    else for (const course of courses) {
      const row = document.createElement("div"); row.className = "topology-detail-row";
      const weekday = new Date(`${course.date}T12:00:00`).toLocaleDateString("zh-CN", { weekday: "short" });
      const time = `${formatMinute(course.startMin)}–${formatMinute(course.endMin)}`;
      const timeText = document.createElement("span"); timeText.textContent = `${weekday}  ${time}`;
      const title = document.createElement("strong"); title.textContent = course.title || course.course?.title || "课程";
      row.append(timeText, title); courseHost.append(row);
    }
    const adjacency = root.querySelector("[data-adjacency-list]"); adjacency.replaceChildren();
    const edges = (campus?.edges || []).filter((edge) => node && (edge.from === node.id || edge.to === node.id));
    if (!node || !edges.length) adjacency.textContent = node ? "没有直达相邻路段。" : "选择建筑查看相邻路段。";
    for (const edge of edges) {
      const other = nodeMap().get(edge.from === node.id ? edge.to : edge.from);
      const row = document.createElement("button"); row.type = "button"; row.className = "topology-detail-route";
      row.textContent = `${other?.name || "建筑"}  ·  步行 ${formatDuration(edge.walkMin)}分  ·  骑行 ${formatDuration(edge.bikeMin)}分`;
      row.addEventListener("click", () => {
        selectedEdgeId = edge.id; selectedNodeId = ""; focusNodeId = ""; renderMap(); renderInspector();
      });
      adjacency.append(row);
    }
    const host = root.querySelector("[data-edge-list]"); host.replaceChildren();
    const byId = nodeMap();
    for (const edge of campus?.edges || []) {
      const row = document.createElement("div"); row.className = `topology-edge-row${selectedEdgeId === edge.id ? " is-selected" : ""}`;
      const from = document.createElement("select"); const to = document.createElement("select");
      for (const endpoint of [from, to]) for (const item of campus.nodes) endpoint.add(new Option(item.name, item.id));
      from.value = edge.from; to.value = edge.to;
      from.setAttribute("aria-label", "路段起点"); to.setAttribute("aria-label", "路段终点");
      const walk = Object.assign(document.createElement("input"), { type: "number", min: "0", step: "0.1", value: String(formatDuration(edge.walkMin)), title: "步行耗时（分钟）", placeholder: "步行分", "aria-label": "步行耗时（分钟）" });
      const bike = Object.assign(document.createElement("input"), { type: "number", min: "0", step: "0.1", value: String(formatDuration(edge.bikeMin)), title: "骑行耗时（分钟）", placeholder: "骑行分", "aria-label": "骑行耗时（分钟）" });
      const attr = document.createElement("select"); attr.setAttribute("aria-label", "路段属性");
      for (const value of EDGE_ATTRS) attr.add(new Option({ normal: "普通道路", stairs: "台阶", blocked: "封闭" }[value], value)); attr.value = edge.attr || "normal";
      const remove = document.createElement("button"); remove.type = "button"; remove.className = "danger-button"; remove.textContent = "删除";
      const label = document.createElement("span"); label.textContent = `${byId.get(edge.from)?.name || edge.from} ↔ ${byId.get(edge.to)?.name || edge.to}`;
      label.addEventListener("click", () => { selectedEdgeId = edge.id; selectedNodeId = ""; renderMap(); renderInspector(); });
      const update = () => { renderMap(); scheduleAutoSave(); };
      from.addEventListener("change", () => { edge.from = from.value; label.textContent = `${nodeMap().get(edge.from)?.name || edge.from} ↔ ${nodeMap().get(edge.to)?.name || edge.to}`; update(); });
      to.addEventListener("change", () => { edge.to = to.value; label.textContent = `${nodeMap().get(edge.from)?.name || edge.from} ↔ ${nodeMap().get(edge.to)?.name || edge.to}`; update(); });
      walk.addEventListener("change", () => { edge.walkMin = Number(walk.value); edge.manualWalk = true; update(); });
      bike.addEventListener("change", () => { edge.bikeMin = Number(bike.value); edge.manualWalk = true; update(); });
      attr.addEventListener("change", () => { edge.attr = attr.value; update(); });
      remove.addEventListener("click", (event) => { event.stopPropagation(); campus.edges = campus.edges.filter((item) => item.id !== edge.id); if (selectedEdgeId === edge.id) selectedEdgeId = ""; renderInspector(); renderMap(); scheduleAutoSave(); });
      row.append(label, from, to, walk, bike, attr, remove); host.append(row);
    }
    if (!host.childElementCount) host.textContent = "还没有通勤路段。";
    renderPresets();
    if (node) renderIso(workshopHost, { ...node, visualStyle: { ...campus.visualStyle, ...node.visualStyle },
      ...(generatedForNodeId === node.id && generated?.modelSpec ? { modelSpec: generated.modelSpec, visualStyle: generated.visualStyle } : {}) });
    else workshopHost.replaceChildren(Object.assign(document.createElement("div"), { className: "empty", textContent: "选择建筑后查看造型蓝图。" }));
  }

  function renderPresets() {
    presetsHost.replaceChildren();
    for (const preset of campus?.buildingPresets || []) {
      const row = document.createElement("div"); row.className = "topology-preset-row";
      const apply = document.createElement("button"); apply.type = "button"; apply.textContent = preset.name || preset.id;
      apply.addEventListener("click", () => {
        const node = selectedNode(); if (!node) return context.toast("请先选中需要应用预设的建筑。");
        node.modelSpec = structuredClone(preset.modelSpec); node.visualStyle = structuredClone(preset.visualStyle || campus.visualStyle || {});
        generated = null; generatedForNodeId = ""; renderMap(); renderInspector(); scheduleAutoSave();
      });
      const rename = document.createElement("button"); rename.type = "button"; rename.textContent = "重命名";
      rename.addEventListener("click", () => {
        const name = window.prompt("预设名称", preset.name || "");
        if (name?.trim()) { preset.name = name.trim(); renderPresets(); scheduleAutoSave(); }
      });
      const remove = document.createElement("button"); remove.type = "button"; remove.className = "danger-button"; remove.textContent = "删除";
      remove.addEventListener("click", () => { campus.buildingPresets = campus.buildingPresets.filter((item) => item.id !== preset.id); renderPresets(); scheduleAutoSave(); });
      row.append(apply, rename, remove); presetsHost.append(row);
    }
    if (!presetsHost.childElementCount) presetsHost.textContent = "尚无建筑预设。选中建筑后可保存造型。";
  }

  function updateUndoButtonState() {
    if (undoButton) undoButton.disabled = !campus || !isConnected() || (!autoSaveTimer && !latestRollbackId);
  }

  function setTopologyStatus(text, stateClass = "") {
    if (!statusTag) return;
    statusTag.textContent = text;
    statusTag.className = stateClass ? `tag ${stateClass}` : "tag";
  }

  function scheduleAutoSave() {
    if (isHydrating || disposed || !campus || !isConnected()) return;
    if (autoSaveTimer) window.clearTimeout(autoSaveTimer);
    setTopologyStatus(`版本 ${revision} / 待自动保存…`, "warn");
    updateUndoButtonState();
    autoSaveTimer = window.setTimeout(() => {
      autoSaveTimer = 0;
      void flushAutoSave({ silentToast: true });
    }, 800);
  }

  async function flushAutoSave({ silentToast = false, successMessage = "校园拓扑已保存并写入 V2 同步账本。" } = {}) {
    if (autoSaveTimer) {
      window.clearTimeout(autoSaveTimer);
      autoSaveTimer = 0;
    }
    if (disposed || !campus || !isConnected()) return;
    if (isSaving) {
      dirtyWhileSaving = true;
      return;
    }
    try {
      await saveCampus(successMessage, { silentToast });
    } catch (error) {
      context.toast(error.message);
      if (error.status === 409) void load();
    }
  }

  async function refreshHistory({ quiet = false } = {}) {
    if (!isConnected() || !campus?.id || disposed) {
      latestRollbackId = "";
      updateUndoButtonState();
      if (historyList) historyList.innerHTML = '<div class="empty">连接桌面服务并加载校区后查看历史版本。</div>';
      return;
    }
    try {
      const result = await historyV2({ entityType: "campus_v2", entityId: campus.id, limit: 20 });
      const items = Array.isArray(result?.items) ? result.items : [];
      latestRollbackId = items.find((item) => item.canRollback !== false)?.historyId || "";
      updateUndoButtonState();
      if (!historyDrawerOpen && quiet) return;
      historyList.replaceChildren();
      if (!items.length) {
        historyList.innerHTML = '<div class="empty">当前校区暂无历史变更记录。</div>';
        return;
      }
      for (const item of items) {
        const row = document.createElement("div");
        row.className = "detail-row";
        const info = document.createElement("div");
        info.className = "stack";
        const title = document.createElement("strong");
        title.textContent = item.summary || `${item.action || "update"} · v${item.prevRevision ?? 0} → v${item.newRevision ?? 0}`;
        const meta = document.createElement("span");
        meta.className = "status-line";
        const when = item.createdAt ? new Date(item.createdAt).toLocaleString("zh-CN") : "";
        meta.textContent = `v${item.prevRevision ?? 0} → v${item.newRevision ?? 0} · 设备 ${item.actorDeviceId || "未知"}${when ? ` · ${when}` : ""}${item.revertsHistoryId ? " · 回退操作" : ""}`;
        info.append(title, meta);
        const action = document.createElement("button");
        action.type = "button";
        action.textContent = "回退到此前";
        action.disabled = item.canRollback === false;
        action.addEventListener("click", async () => {
          action.disabled = true;
          try {
            if (autoSaveTimer) { window.clearTimeout(autoSaveTimer); autoSaveTimer = 0; }
            await rollbackHistoryV2(item.historyId);
            await load();
            await refreshHistory();
            context.toast("已回退校区到选定变更之前。");
          } catch (error) {
            context.toast(error.message);
            action.disabled = item.canRollback === false;
          }
        });
        row.append(info, action);
        historyList.append(row);
      }
    } catch (error) {
      if (!quiet) context.toast(error.message);
    }
  }

  async function undoLatest() {
    if (!campus?.id || !isConnected() || disposed) return;
    if (autoSaveTimer) {
      window.clearTimeout(autoSaveTimer);
      autoSaveTimer = 0;
      await load();
      context.toast("已撤销尚未保存的本地调整。");
      return;
    }
    try {
      const result = await historyV2({ entityType: "campus_v2", entityId: campus.id, limit: 20 });
      const items = Array.isArray(result?.items) ? result.items : [];
      const target = items.find((item) => item.canRollback !== false);
      if (!target) {
        latestRollbackId = "";
        updateUndoButtonState();
        return context.toast("当前没有可撤回的校区变更。");
      }
      await rollbackHistoryV2(target.historyId);
      await load();
      await refreshHistory({ quiet: true });
      context.toast("已撤回上一步校区变更。");
    } catch (error) {
      context.toast(error.message);
    }
  }

  async function load() {
    if (!isConnected() || disposed) return;
    isHydrating = true;
    try {
      const response = await sync();
      const selected = response.entities.find((item) => item.entityType === "campus_v2" && !item.deleted
        && item.entityId === campusId());
      if (!selected) {
        campus = null;
        latestRollbackId = "";
        renderMap(); renderInspector(); updateUndoButtonState();
        return;
      }
      campus = structuredClone(selected.payload); revision = selected.revision;
      if (!selectedNodeId || !campus.nodes.some((node) => node.id === selectedNodeId)) selectedNodeId = campus.nodes[0]?.id || "";
      try { matrix = await horizonMatrix(campus.id, monday(localDate()), 14); } catch { matrix = null; }
      renderMap(); renderInspector();
      setTopologyStatus(`版本 ${revision} / 已加载`);
    } finally {
      isHydrating = false;
    }
    void refreshHistory({ quiet: true });
  }

  async function saveCampus(successMessage = "校园拓扑已保存并写入 V2 同步账本。", { silentToast = false } = {}) {
    if (!campus || !isConnected()) throw new Error("请先连接桌面服务并加载一个 V2 校区。");
    isSaving = true;
    dirtyWhileSaving = false;
    setTopologyStatus("正在保存…");
    try {
      const envelope = { schemaVersion: 2, changeId: crypto.randomUUID(), entityType: "campus_v2", entityId: campus.id,
        campusId: campus.id, baseRevision: revision, revision: revision + 1, deleted: false,
        updatedAt: new Date().toISOString(), payload: campus };
      const response = await pushSync([envelope]);
      const receipt = response.receipts?.find((item) => (item.clientMutationId ?? item.changeId) === envelope.changeId);
      if (receipt?.status === "conflict") {
        void load();
        throw new Error("校区版本已更新（产生同步冲突），已自动刷新最新版本，请检查 L5 同步冲突。");
      }
      if (!receipt || (receipt.status !== "applied" && receipt.status !== "duplicate")) throw new Error("服务器未确认校区保存，请检查同步冲突。");
      revision = receipt.revision;
      setTopologyStatus(`版本 ${revision} / ${silentToast ? "已自动保存" : "已保存"}`, "ok");
      if (!silentToast) context.toast(successMessage);
      void refreshHistory({ quiet: true });
    } catch (error) {
      setTopologyStatus(`版本 ${revision} / 保存失败`, "warn");
      throw error;
    } finally {
      isSaving = false;
      updateUndoButtonState();
      if (dirtyWhileSaving && !disposed) {
        dirtyWhileSaving = false;
        scheduleAutoSave();
      } else if (pendingRemoteReload && !disposed && !isDragging && !isEditingInside()) {
        pendingRemoteReload = false;
        void load();
      }
    }
  }

  nodeFormFields.forEach((field) => {
    field.addEventListener("input", () => {
      const node = selectedNode(); if (!node || isHydrating) return;
      const key = field.dataset.nodeField;
      if (key === "aliases") {
        node[key] = field.value.split(",").map((item) => item.trim()).filter(Boolean);
      } else if (key === "x" || key === "y") {
        const value = Number(field.value);
        if (!Number.isFinite(value)) return;
        node[key] = value;
      } else {
        node[key] = field.value;
      }
      renderMap();
      scheduleAutoSave();
    });
    field.addEventListener("change", () => {
      const node = selectedNode(); if (!node || isHydrating) return;
      const key = field.dataset.nodeField;
      node[key] = key === "aliases" ? field.value.split(",").map((item) => item.trim()).filter(Boolean)
        : key === "x" || key === "y" ? (Number.isFinite(Number(field.value)) ? Number(field.value) : node[key]) : field.value;
      renderMap(); renderInspector();
      scheduleAutoSave();
    });
  });
  root.querySelector("[data-add-node]").addEventListener("click", () => {
    if (!campus) return context.toast("先创建或同步校区，再添加建筑。");
    const id = `node-${crypto.randomUUID().slice(0, 8)}`;
    const node = { id, name: "新建筑", code: id.toUpperCase(), kind: "teaching", x: campus.nodes.length * 12,
      y: campus.nodes.length * 8, w: 10, d: 10, h: 8, open: "全天", peakQueue: "0", aliases: [] };
    campus.nodes.push(node); selectedNodeId = node.id; selectedEdgeId = ""; renderMap(); renderInspector();
    scheduleAutoSave();
    root.querySelector("[data-node-field='name']").focus();
  });
  root.querySelector("[data-delete-node]").addEventListener("click", () => {
    if (!selectedNode() || campus.nodes.length <= 1) return context.toast("校区至少需要保留一个建筑节点。");
    campus.nodes = campus.nodes.filter((node) => node.id !== selectedNodeId);
    campus.edges = campus.edges.filter((edge) => edge.from !== selectedNodeId && edge.to !== selectedNodeId);
    if (campus.defaultStartNodeId === selectedNodeId) campus.defaultStartNodeId = campus.nodes[0].id;
    if (campus.defaultGoalNodeId === selectedNodeId) campus.defaultGoalNodeId = campus.nodes[0].id;
    selectedNodeId = campus.nodes[0].id; renderMap(); renderInspector();
    scheduleAutoSave();
  });
  root.querySelector("[data-add-edge]").addEventListener("click", () => {
    if (!campus || campus.nodes.length < 2) return context.toast("至少需要两个建筑才能添加路段。");
    const fromNode = selectedNode() || campus.nodes[0];
    const toNode = campus.nodes.find((node) => node.id !== fromNode.id);
    campus.edges.push({ id: `route-${crypto.randomUUID().slice(0, 8)}`, from: fromNode.id, to: toNode.id, attr: "normal", walkMin: 5, bikeMin: 2 });
    renderInspector(); renderMap();
    scheduleAutoSave();
  });
  root.querySelectorAll("[name='heat-layer']").forEach((radio) => radio.addEventListener("change", () => {
    if (!radio.checked) return;
    layer = radio.value; renderMap();
    root.querySelector("[data-map-legend]").textContent = layer === "tasks" ? "排程负荷 / 色度与光柱表示未来 7 天的排程分钟"
      : layer === "commute" ? "通勤瓶颈 / 加粗道路表示耗时较高或跨楼频次较高"
        : layer === "courses" ? "课程驻留 / 建筑色度与光柱表示本周课程节数"
          : "拖动建筑校准位置，滚轮缩放，拖动空白区域平移";
  }));
  root.querySelectorAll("[data-map-mode]").forEach((button) => button.addEventListener("click", () => {
    mapMode = button.dataset.mapMode; root.querySelectorAll("[data-map-mode]").forEach((item) => item.setAttribute("aria-pressed", String(item === button)));
    renderMap();
  }));
  root.querySelectorAll("[data-map-zoom]").forEach((button) => button.addEventListener("click", () => {
    if (button.dataset.mapZoom === "reset") { zoom = 1; panX = 0; panY = 0; }
    else zoom = Math.max(0.55, Math.min(2.5, zoom * (button.dataset.mapZoom === "in" ? 1.18 : 0.84)));
    const viewport = mapHost.querySelector(".topology-viewport");
    if (viewport) viewport.setAttribute("transform", `translate(${panX} ${panY}) scale(${zoom})`);
  }));
  root.querySelector("[data-topology-save]").addEventListener("click", async (event) => {
    const button = event.currentTarget; button.disabled = true;
    try { await flushAutoSave({ silentToast: false }); }
    finally { button.disabled = false; }
  });
  undoButton.addEventListener("click", () => { void undoLatest(); });
  historyToggle.addEventListener("click", () => {
    historyDrawerOpen = !historyDrawerOpen;
    historyPanel.classList.toggle("is-hidden", !historyDrawerOpen);
    historyToggle.setAttribute("aria-expanded", String(historyDrawerOpen));
    if (historyDrawerOpen) void refreshHistory();
  });
  root.querySelector("[data-topology-history-refresh]").addEventListener("click", () => { void refreshHistory(); });
  root.querySelector("[data-topology-history-close]").addEventListener("click", () => {
    historyDrawerOpen = false;
    historyPanel.classList.add("is-hidden");
    historyToggle.setAttribute("aria-expanded", "false");
  });
  root.querySelector("[data-add-preset]").addEventListener("click", async () => {
    const node = selectedNode();
    if (!node?.modelSpec) return context.toast("先选择建筑并生成或应用一种造型。");
    const name = root.querySelector("[data-preset-name]").value.trim() || window.prompt("预设名称", node.name);
    if (!name?.trim()) return;
    campus.buildingPresets = [...(campus.buildingPresets || []), { id: `preset-${crypto.randomUUID().slice(0, 8)}`,
      name: name.trim(), modelSpec: structuredClone(node.modelSpec), visualStyle: structuredClone(node.visualStyle || campus.visualStyle || {}) }];
    renderPresets();
    await flushAutoSave({ silentToast: false, successMessage: "建筑预设已保存至 V2 同步账本。" });
  });
  root.querySelector("[data-generate-style]").addEventListener("click", async () => {
    const node = selectedNode();
    if (!node) return context.toast("请先选择要生成造型的建筑。");
    const button = root.querySelector("[data-generate-style]"); button.disabled = true;
    try {
      generated = await generateBuildingStyle({ description: root.querySelector("[data-style-description]").value || node.name || "校园建筑",
        styleMode: root.querySelector("[data-style-mode]").value,
        visualStyle: { strokeWidth: Number(root.querySelector("[data-style-stroke]").value),
          shadowDepth: Number(root.querySelector("[data-style-shadow]").value),
          windowDensity: Number(root.querySelector("[data-style-windows]").value), tint: root.querySelector("[data-style-tint]").value.trim() },
        baseFootprint: { w: node.w || 12, d: node.d || 10, h: node.h || 9 } });
      generatedForNodeId = node.id;
      node.modelSpec = structuredClone(generated.modelSpec); node.visualStyle = structuredClone(generated.visualStyle);
      renderMap(); renderInspector();
      root.querySelector("[data-style-status]").textContent = `已应用蓝图 / ${generated.source === "llm" ? "模型生成" : "本地规则"} / ${node.name}`;
      scheduleAutoSave();
    } catch (error) { context.toast(error.message); }
    finally { button.disabled = false; }
  });
  root.querySelector("[data-save-style]").addEventListener("click", async () => {
    const node = selectedNode();
    if (!node?.modelSpec || !generated || generatedForNodeId !== node.id) return context.toast("请先为当前选中建筑生成蓝图。");
    const name = root.querySelector("[data-preset-name]").value.trim();
    if (name) campus.buildingPresets = [...(campus.buildingPresets || []), {
      id: `preset-${crypto.randomUUID().slice(0, 8)}`, name, modelSpec: structuredClone(node.modelSpec), visualStyle: structuredClone(node.visualStyle) }];
    renderPresets();
    await flushAutoSave({ silentToast: false, successMessage: "蓝图和校区已同步至 V2 账本。" });
  });
  const onV2Sync = () => {
    if (disposed || !isConnected()) return;
    if (isDragging || isSaving || autoSaveTimer !== 0 || isEditingInside()) {
      pendingRemoteReload = true;
      return;
    }
    pendingRemoteReload = false;
    void load();
  };
  const onFocusOut = () => {
    window.setTimeout(() => {
      if (disposed || !pendingRemoteReload || isDragging || isSaving || autoSaveTimer !== 0 || isEditingInside()) return;
      pendingRemoteReload = false;
      void load();
    }, 0);
  };
  const onKeyDown = (event) => {
    if (disposed) return;
    if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
    if (event.key.toLowerCase() !== "z") return;
    const active = document.activeElement;
    if (active && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName)) return;
    if (active?.isContentEditable) return;
    event.preventDefault();
    void undoLatest();
  };
  window.addEventListener("slotgrid:v2-sync", onV2Sync);
  window.addEventListener("keydown", onKeyDown);
  root.addEventListener("focusout", onFocusOut);
  root.querySelectorAll("[name='heat-layer']").forEach((radio) => { if (radio.checked) { layer = radio.value; } });
  if (isConnected()) load().catch((error) => context.toast(error.message));
  return () => {
    disposed = true;
    if (autoSaveTimer) {
      window.clearTimeout(autoSaveTimer);
      autoSaveTimer = 0;
    }
    window.removeEventListener("slotgrid:v2-sync", onV2Sync);
    window.removeEventListener("keydown", onKeyDown);
    root.removeEventListener("focusout", onFocusOut);
  };
}

function localDate() {
  const value = new Date();
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
}

function addDays(value, days) {
  const date = new Date(`${value}T12:00:00`);
  date.setDate(date.getDate() + days);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function monday(value) {
  const date = new Date(`${value}T12:00:00`);
  const weekday = date.getDay() || 7;
  date.setDate(date.getDate() - weekday + 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function formatMinute(value) {
  const minute = Math.max(0, Number(value) || 0);
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function formatDuration(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.round(number * 10) / 10;
}
