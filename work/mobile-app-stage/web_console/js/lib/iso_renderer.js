export const SVG_NS = "http://www.w3.org/2000/svg";

const KINDS = {
  teaching: { roof: "var(--sg-elevated)", facade: "var(--sg-panel)", shade: "var(--sg-ink-2)", band: "var(--sg-signal)" },
  dorm: { roof: "var(--sg-elevated)", facade: "var(--sg-panel)", shade: "var(--sg-ink-2)", band: "var(--sg-signal)" },
  library: { roof: "var(--sg-elevated)", facade: "var(--sg-panel)", shade: "var(--sg-ink-2)", band: "var(--sg-signal)" },
  canteen: { roof: "var(--sg-elevated)", facade: "var(--sg-panel)", shade: "var(--sg-ink-2)", band: "var(--sg-signal)" },
  depot: { roof: "var(--sg-elevated)", facade: "var(--sg-panel)", shade: "var(--sg-ink-2)", band: "var(--sg-signal)" },
};
const PART_TYPES = new Set(["box", "gable", "roof", "dome", "wing", "plaza", "bridge"]);

export function svgElement(name, attributes = {}) {
  const element = document.createElementNS(SVG_NS, name);
  Object.entries(attributes).forEach(([key, value]) => element.setAttribute(key, String(value)));
  return element;
}

function polygon(group, points, fill, stroke, width = 1) {
  const element = svgElement("polygon", {
    points: points.map((point) => point.join(",")).join(" "), fill, stroke, "stroke-width": width,
    "stroke-linejoin": "round",
  });
  group.append(element);
  return element;
}

function drawBox(group, project, x, y, w, d, h, z, palette, style, roof = palette.roof, windows = true) {
  polygon(group, [project(x - w, y + d, z + h), project(x + w, y + d, z + h),
    project(x + w, y + d, z), project(x - w, y + d, z)], palette.facade, palette.shade, style.strokeWidth);
  polygon(group, [project(x + w, y + d, z + h), project(x + w, y - d, z + h),
    project(x + w, y - d, z), project(x + w, y + d, z)], palette.shade, palette.shade, style.strokeWidth);
  polygon(group, [project(x - w, y - d, z + h), project(x + w, y - d, z + h),
    project(x + w, y + d, z + h), project(x - w, y + d, z + h)], roof, palette.shade, style.strokeWidth);
  if (!windows || style.windowDensity <= 0) return;
  const columns = Math.min(7, Math.floor((w * 2 - 4) / 6));
  const rows = Math.min(6, Math.floor((h - 3) / 6));
  for (let column = 0; column < columns; column += 1) {
    const left = x - w + 3 + column * ((w * 2 - 6) / Math.max(1, columns - 1));
    const side = y - d + 3 + column * ((d * 2 - 6) / Math.max(1, columns - 1));
    for (let row = 0; row < rows; row += 1) {
      const floor = z + 2.5 + row * ((h - 5) / Math.max(1, rows - 1));
      polygon(group, [project(left, y + d + 0.1, floor), project(left + 1.5, y + d + 0.1, floor),
        project(left + 1.5, y + d + 0.1, floor + 2), project(left, y + d + 0.1, floor + 2)], "var(--sg-signal)", "none", 0);
      polygon(group, [project(x + w + 0.1, side, floor), project(x + w + 0.1, side + 1.5, floor),
        project(x + w + 0.1, side + 1.5, floor + 2), project(x + w + 0.1, side, floor + 2)], "#cfb778", "none", 0);
    }
  }
}

function bounded(value, fallback, minimum, maximum) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(minimum, Math.min(maximum, number)) : fallback;
}

function drawPart(group, project, part, palette, style) {
  if (!part || !PART_TYPES.has(part.type)) return;
  const partPalette = { ...palette, ...(part.palette || {}) };
  const x = bounded(part.x, 0, -22, 22);
  const y = bounded(part.y, 0, -22, 22);
  const z = bounded(part.z, 0, 0, 51);
  const w = bounded(part.w, 10, 1, 25);
  const d = bounded(part.d, 8, 1, 20);
  const h = bounded(part.h, 9, 1, 48);
  if (part.type === "dome") {
    const [cx, cy] = project(x, y, z + h * 0.65);
    group.append(svgElement("ellipse", { cx, cy, rx: Math.max(w, d) * 1.45, ry: h * 0.57,
      fill: partPalette.roof, stroke: partPalette.shade, "stroke-width": style.strokeWidth }));
    return;
  }
  if (part.type === "gable" || part.type === "roof") {
    polygon(group, [project(x - w, y + d, z), project(x + w, y + d, z), project(x, y + d, z + h)],
      partPalette.facade, partPalette.shade, style.strokeWidth);
    polygon(group, [project(x, y + d, z + h), project(x + w, y + d, z), project(x + w, y - d, z),
      project(x, y - d, z + h)], partPalette.roof, partPalette.shade, style.strokeWidth);
    return;
  }
  drawBox(group, project, x, y, w, d, part.type === "plaza" ? Math.min(2, h) : h, z,
    partPalette, style, partPalette.roof, part.type !== "plaza" && part.windows !== false);
}

export function drawIsoBuilding(group, node, { project, scale = 2, selected = false, heat = 0, courseCount = 0 } = {}) {
  const kind = KINDS[node.kind] || KINDS.teaching;
  const palette = { ...kind, ...(node.modelSpec?.palette || {}) };
  const style = {
    strokeWidth: bounded(node.visualStyle?.strokeWidth, 0.75, 0.2, 3),
    shadowDepth: bounded(node.visualStyle?.shadowDepth, 5, 0, 12),
    windowDensity: bounded(node.visualStyle?.windowDensity, 0.8, 0, 2),
  };
  if (node.visualStyle?.tint) palette.roof = node.visualStyle.tint;
  const x = Number(node.x) || 0;
  const y = Number(node.y) || 0;
  const w = bounded(node.w, 10, 3, 30);
  const d = bounded(node.d, 8, 3, 26);
  const h = bounded(node.h, 9, 3, 42);
  const base = project(x, y, 0);
  if (false && style.shadowDepth) {
    const shadow = svgElement("ellipse", { cx: base[0] + style.shadowDepth * scale * 0.65,
      cy: base[1] + style.shadowDepth * scale * 0.33, rx: (w + d) * scale * 0.82,
      ry: (w + d) * scale * 0.29, fill: "#283738", opacity: "0.17" });
    group.append(shadow);
  }
  const slabs = project(x, y, 0);
  polygon(group, [project(x - w - 1.3, y + d + 1.2, 0), project(x + w + 1.3, y + d + 1.2, 0),
    project(x + w + 1.3, y - d - 1.2, 0), project(x - w - 1.3, y - d - 1.2, 0)],
  "var(--sg-recess)", "var(--sg-line-strong)", 0.45);

  const model = node.modelSpec?.parts;
  if (Array.isArray(model) && model.length) {
    const localProject = (partX, partY, z) => project(x + partX, y + partY, z);
    model.slice(0, 20).forEach((part) => drawPart(group, localProject, part, palette, style));
  } else if (node.kind === "dorm") {
    drawBox(group, project, x - w * 0.52, y, w * 0.43, d, h, 1.2, palette, style);
    drawBox(group, project, x + w * 0.52, y, w * 0.41, d, h * 0.84, 1.2, palette, style);
    drawBox(group, project, x, y, w * 0.16, d * 0.72, h * 0.58, 1.2, palette, style, palette.band, false);
  } else if (node.kind === "library") {
    drawBox(group, project, x, y, w, d * 0.84, h * 0.69, 1.2, palette, style);
    polygon(group, [project(x - w, y + d * 0.78, h * 0.7), project(x + w, y + d * 0.78, h * 0.7),
      project(x, y + d * 0.78, h)], palette.band, palette.shade, style.strokeWidth);
    drawBox(group, project, x, y + d * 0.84, w * 0.72, 1.1, 1.8, h * 0.69, palette, style, palette.band, false);
  } else if (node.kind === "canteen") {
    drawBox(group, project, x, y, w, d, h * 0.64, 1.2, palette, style);
    for (let index = 0; index < 3; index += 1) {
      const left = x - w + (w * 2 * index) / 3;
      const right = x - w + (w * 2 * (index + 1)) / 3;
      polygon(group, [project(left, y + d, h * 0.64 + 1.2), project(right, y + d, h + 1.2),
        project(right, y - d, h + 1.2), project(left, y - d, h * 0.64 + 1.2)], palette.roof, palette.shade, style.strokeWidth);
    }
  } else if (node.kind === "depot") {
    drawBox(group, project, x, y - d * 0.1, w, d * 0.84, h, 1.2, palette, style, palette.roof, false);
    for (const offset of [-0.48, 0.4]) {
      polygon(group, [project(x + w * offset, y + d * 0.84, 1.8), project(x + w * (offset + 0.3), y + d * 0.84, 1.8),
        project(x + w * (offset + 0.3), y + d * 0.84, h * 0.58), project(x + w * offset, y + d * 0.84, h * 0.58)], "var(--sg-ink-2)", palette.shade, 0.5);
    }
  } else {
    drawBox(group, project, x, y, w, d, h, 1.2, palette, style);
    drawBox(group, project, x - w * 0.15, y, w * 0.34, d * 0.47, 2.2, h + 1.2, palette, style, palette.band, false);
  }

  const top = project(x, y, h + 2);
  if (heat > 0 || selected) {
    group.append(svgElement("path", { d: `M ${top[0]} ${top[1] - 5} v -${12 + heat * 17}`,
      stroke: selected ? "var(--sg-signal)" : "var(--sg-warn)", "stroke-width": 2 + heat * 1.5, opacity: "0.9" }));
    const halo = svgElement("ellipse", { cx: slabs[0], cy: slabs[1], rx: (w + d) * scale,
      ry: (w + d) * scale * 0.42, fill: "none", stroke: selected ? "var(--sg-signal)" : "var(--sg-warn)",
      "stroke-width": selected ? 1.4 : 0.9, "stroke-dasharray": selected ? "none" : "4 3" });
    group.append(halo);
  }
  if (courseCount > 0) {
    const badge = svgElement("g", { class: "topology-course-badge", transform: `translate(${top[0] + 24} ${top[1] - 14})` });
    badge.append(svgElement("rect", { x: -15, y: -7, width: 31, height: 15, rx: 2 }));
    const text = svgElement("text", { x: 0, y: 3, "text-anchor": "middle" });
    text.textContent = `${courseCount}课`;
    badge.append(text);
    group.append(badge);
  }
  return { top, base, palette, scale };
}

export function renderIso(container, node, { selected = false, onSelect = () => {} } = {}) {
  container.replaceChildren();
  const svg = svgElement("svg", { viewBox: "0 0 420 300", role: "img", "aria-label": node?.name || "校园建筑" });
  const group = svgElement("g");
  const previewNode = { kind: "teaching", w: 10, d: 8, h: 9, ...node };
  const parts = previewNode.modelSpec?.parts || [];
  const extentX = Math.max((Number(previewNode.w) || 10) + (Number(previewNode.d) || 8),
    ...parts.map((part) => Math.abs(Number(part.x) || 0) + (Number(part.w) || 10) + Math.abs(Number(part.y) || 0) + (Number(part.d) || 8)));
  const extentY = Math.max((Number(previewNode.h) || 9) + extentX / 2,
    ...parts.map((part) => (Number(part.z) || 0) + (Number(part.h) || 9) + Math.abs((Number(part.x) || 0) + (Number(part.y) || 0)) / 2 + (Number(part.w) || 10) + (Number(part.d) || 8)));
  const scale = Math.min(4.8, 360 / (extentX * 2), 180 / (extentY + extentX / 2));
  const projectedHeight = (extentY + extentX / 2) * scale;
  const baseline = 77 + (180 - projectedHeight) / 2 + extentY * scale;
  const project = (x, y, z) => [210 + (x - y) * scale, baseline + (x + y) * scale / 2 - z * scale];
  drawIsoBuilding(group, previewNode, { project, scale, selected });
  const name = svgElement("text", { x: 210, y: 28, "text-anchor": "middle", class: "topology-blueprint-name" });
  name.textContent = previewNode.name || "建筑蓝图";
  group.append(name);
  group.addEventListener("click", onSelect);
  svg.append(group);
  container.append(svg);
  return svg;
}
