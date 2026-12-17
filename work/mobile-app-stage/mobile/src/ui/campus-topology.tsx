import * as React from 'react';
import { Alert, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { BuildingKind, BuildingSizePreset, CampusEdgeV2, CampusNodeV2, CampusProfileV2, EdgeAttr, MapViewMode, MobilityProfile } from '@/src/domain/contracts';
import {
  addBuildingToCampus, BUILDING_SIZE_PRESETS, computeShortestPathV2, moveBuildingInCampus,
  removeBuildingFromCampus, setEdgeAttr, toggleEdgeBetweenNodes, updateBuildingInCampus,
} from '@/src/domain/campus-v2';
import { buildIsoBuildingGeometry, projectIso, projectPlanar, sortNodesByIsoDepth, unprojectIso, unprojectPlanar } from '@/src/domain/map-projection';
import { useThemeTokens } from '@/src/state/app-state';
import { SlotgridIcon, type SlotgridIconName } from './icons';

const MAP_VIEW_BOX = { width: 380, height: 240 };
const MAP_COLORS = {
  ground: '#14191C',
  groundGrid: '#303A3E',
  edge: '#788487',
  edgeLabel: '#E2E5DF',
  edgeLabelBackground: '#1C2529',
  text: '#F0F0EB',
  muted: '#ADB6B4',
  active: '#FFFA00',
  danger: '#D9381E',
  node: '#293439',
  selected: '#E4E8E0',
};

export type CampusTopologyCanvasProps = {
  campus: CampusProfileV2;
  mobility: MobilityProfile;
  mapView: MapViewMode;
  onMapViewChange?: (view: MapViewMode) => void;
  activeNodeIds?: string[];
  activeEdgeIds?: string[];
  currentNodeId?: string;
  alertNodeId?: string | null;
  selectedNodeId?: string | null;
  connectFromNodeId?: string | null;
  interactionMode?: 'view' | 'move' | 'place' | 'connect';
  onNodePress?: (node: CampusNodeV2) => void;
  onEdgePress?: (edge: CampusEdgeV2) => void;
  onCanvasPress?: (x: number, y: number) => void;
  routeMinutes?: number | null;
  compact?: boolean;
};

type EdgeGeometry = { edge: CampusEdgeV2; points: Array<{ x: number; y: number }>; middle: { x: number; y: number } };

function mapPoint(x: number, y: number, mapView: MapViewMode) {
  return mapView === '2d' ? projectPlanar(x, y) : projectIso(x, y);
}

function canvasCoordinates(x: number, y: number, width: number, height: number, mapView: MapViewMode) {
  const scale = Math.min(width / MAP_VIEW_BOX.width, height / MAP_VIEW_BOX.height);
  const offsetX = (width - MAP_VIEW_BOX.width * scale) / 2;
  const offsetY = (height - MAP_VIEW_BOX.height * scale) / 2;
  const sx = (x - offsetX) / scale;
  const sy = (y - offsetY) / scale;
  if (sx < 0 || sx > MAP_VIEW_BOX.width || sy < 0 || sy > MAP_VIEW_BOX.height) return null;
  return mapView === '2d' ? unprojectPlanar(sx, sy) : unprojectIso(sx, sy);
}

function roadGeometry(edge: CampusEdgeV2, campus: CampusProfileV2, mapView: MapViewMode, index: number): EdgeGeometry | null {
  const from = campus.nodes.find((node) => node.id === edge.from);
  const to = campus.nodes.find((node) => node.id === edge.to);
  if (!from || !to) return null;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy) || 1;
  const direction = index % 2 === 0 ? 1 : -1;
  const offset = Math.min(14, length * 0.12) * direction;
  const bend = { x: (from.x + to.x) / 2 - dy / length * offset, y: (from.y + to.y) / 2 + dx / length * offset };
  const logicalPoints = [{ x: from.x, y: from.y }, bend, { x: to.x, y: to.y }];
  const points = logicalPoints.map((point) => mapPoint(point.x, point.y, mapView));
  const firstLength = Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y);
  const secondLength = Math.hypot(points[2].x - points[1].x, points[2].y - points[1].y);
  const halfPath = (firstLength + secondLength) / 2;
  const middle = halfPath <= firstLength
    ? { x: points[0].x + (points[1].x - points[0].x) * halfPath / (firstLength || 1), y: points[0].y + (points[1].y - points[0].y) * halfPath / (firstLength || 1) }
    : { x: points[1].x + (points[2].x - points[1].x) * (halfPath - firstLength) / (secondLength || 1), y: points[1].y + (points[2].y - points[1].y) * (halfPath - firstLength) / (secondLength || 1) };
  return { edge, points, middle };
}

function roadMinutes(edge: CampusEdgeV2, mobility: MobilityProfile): number | null {
  if (edge.attr === 'blocked' || (edge.attr === 'stairs' && !mobility.allowStairs)) return null;
  return edge.walkMin <= 3 ? edge.walkMin : Math.ceil(edge.walkMin * mobility.ratio) + mobility.overheadMin;
}

function pathData(points: readonly { x: number; y: number }[]) {
  return points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(' ');
}

function distanceToPath(x: number, y: number, points: readonly { x: number; y: number }[]) {
  let minimum = Number.POSITIVE_INFINITY;
  for (let index = 1; index < points.length; index += 1) {
    const start = points[index - 1];
    const end = points[index];
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const ratio = Math.max(0, Math.min(1, ((x - start.x) * dx + (y - start.y) * dy) / (dx * dx + dy * dy || 1)));
    minimum = Math.min(minimum, Math.hypot(x - start.x - dx * ratio, y - start.y - dy * ratio));
  }
  return minimum;
}

export function CampusTopologyCanvas({
  campus, mobility, mapView, onMapViewChange, activeNodeIds, activeEdgeIds, currentNodeId,
  alertNodeId, selectedNodeId, connectFromNodeId, interactionMode = 'view', onNodePress,
  onEdgePress, onCanvasPress, routeMinutes: routeMinutesProp, compact = false,
}: CampusTopologyCanvasProps) {
  const theme = useThemeTokens();
  const surfaceId = React.useId().replace(/:/g, '');
  const isoGridId = `campus-iso-grid-${surfaceId}`;
  const flatGridId = `campus-flat-grid-${surfaceId}`;
  const [layout, setLayout] = React.useState({ width: 0, height: 0 });
  const touchStart = React.useRef<{ pageX: number; pageY: number; moved: boolean } | null>(null);
  const mapNodeIds = new Set(campus.nodes.map((node) => node.id));
  const defaultRoute = computeShortestPathV2(campus, campus.defaultStartNodeId, campus.defaultGoalNodeId, mobility);
  const routeNodeIdsForPath = defaultRoute?.nodeIds ?? [];
  const routeEdgeIds = activeEdgeIds ?? campus.edges.filter((edge) => routeNodeIdsForPath.some((nodeId, index) => {
    const nextId = routeNodeIdsForPath[index + 1];
    return nextId !== undefined && ((edge.from === nodeId && edge.to === nextId) || (edge.from === nextId && edge.to === nodeId));
  })).map((edge) => edge.id);
  const routeNodeIds = activeNodeIds ?? defaultRoute?.nodeIds ?? [];
  const effectiveMinutes = routeMinutesProp === undefined ? defaultRoute?.minutes ?? null : routeMinutesProp;
  const nodePoints = new Map(campus.nodes.map((node) => [node.id, mapPoint(node.x, node.y, mapView)]));
  const edgeGeometry = campus.edges.map((edge, index) => roadGeometry(edge, campus, mapView, index)).filter((item): item is EdgeGeometry => item !== null);
  const codeFor = (value: string) => Array.from(value).slice(0, mapView === '2d' ? 7 : 5).join('');
  const shortNameFor = (value: string) => {
    const chars = Array.from(value);
    return chars.length > (mapView === '2d' ? 6 : 5) ? `${chars.slice(0, mapView === '2d' ? 5 : 4).join('')}…` : value;
  };
  const nodeHitAreas = new Map(campus.nodes.map((node) => {
    const point = nodePoints.get(node.id) ?? mapPoint(node.x, node.y, mapView);
    if (mapView === '2d') return [node.id, { left: point.x - 34, right: point.x + 34, top: point.y - 14, bottom: point.y + 34 }] as const;
    const label = `${codeFor(node.code)} ${shortNameFor(node.name)}`;
    const labelWidth = Math.min(69, Math.max(43, Array.from(label).length * 4.4 + 9));
    const points = buildIsoBuildingGeometry(node).flatMap((face) => face.points);
    return [node.id, {
      left: Math.min(point.x - labelWidth / 2, ...points.map((vertex) => vertex.x)),
      right: Math.max(point.x + labelWidth / 2, ...points.map((vertex) => vertex.x)),
      top: Math.min(...points.map((vertex) => vertex.y)) - 16,
      bottom: Math.max(...points.map((vertex) => vertex.y)),
    }] as const;
  }));

  const scale = Math.min(layout.width / MAP_VIEW_BOX.width, layout.height / MAP_VIEW_BOX.height);

  function startCanvasTouch(event: { nativeEvent: { pageX: number; pageY: number } }) {
    touchStart.current = { pageX: event.nativeEvent.pageX, pageY: event.nativeEvent.pageY, moved: false };
  }

  function trackCanvasTouch(event: { nativeEvent: { pageX: number; pageY: number } }) {
    const start = touchStart.current;
    if (start && Math.hypot(event.nativeEvent.pageX - start.pageX, event.nativeEvent.pageY - start.pageY) > 10) start.moved = true;
  }

  function handleBlankPress(event: { nativeEvent: { locationX: number; locationY: number } }) {
    const touch = touchStart.current;
    touchStart.current = null;
    if (touch?.moved) return;
    if (layout.width <= 0 || layout.height <= 0) return;
    const offsetX = (layout.width - MAP_VIEW_BOX.width * scale) / 2;
    const offsetY = (layout.height - MAP_VIEW_BOX.height * scale) / 2;
    const sx = (event.nativeEvent.locationX - offsetX) / scale;
    const sy = (event.nativeEvent.locationY - offsetY) / scale;
    if (sx < 0 || sx > MAP_VIEW_BOX.width || sy < 0 || sy > MAP_VIEW_BOX.height) return;
    const hitNode = campus.nodes.find((node) => {
      const area = nodeHitAreas.get(node.id);
      return area && sx >= area.left && sx <= area.right && sy >= area.top && sy <= area.bottom;
    });
    const hitEdge = edgeGeometry.find(({ points }) => distanceToPath(sx, sy, points) <= 10);
    if (hitNode || hitEdge) {
      if (Platform.OS !== 'web') {
        if (hitNode) onNodePress?.(hitNode);
        else if (hitEdge) onEdgePress?.(hitEdge.edge);
      }
      return;
    }
    if (!onCanvasPress) return;
    const point = canvasCoordinates(event.nativeEvent.locationX, event.nativeEvent.locationY, layout.width, layout.height, mapView);
    if (!point) return;
    onCanvasPress(point.x, point.y);
  }

  function chooseView(nextView: MapViewMode) {
    if (nextView !== mapView) onMapViewChange?.(nextView);
  }

  return <View style={canvasStyles.frame}>
    <View style={canvasStyles.caption}>
      <Text numberOfLines={1} style={canvasStyles.captionTitle}>{campus.school} · {campus.name}</Text>
      <View style={canvasStyles.viewSwitch}>
        {([['2.5d', '2.5D 沙盘'], ['2d', '2D 节点']] as const).map(([view, title]) =>
          <Pressable key={view} accessibilityRole="button" accessibilityState={{ selected: mapView === view }} onPress={() => chooseView(view)}
            style={[canvasStyles.viewButton, mapView === view && canvasStyles.viewButtonSelected]}>
            <Text style={[canvasStyles.viewButtonText, mapView === view && canvasStyles.viewButtonTextSelected]}>{title}</Text>
          </Pressable>)}
      </View>
    </View>
    <View onLayout={(event) => setLayout(event.nativeEvent.layout)} onTouchStart={startCanvasTouch} onTouchMove={trackCanvasTouch} onTouchEnd={handleBlankPress}
      style={[canvasStyles.mapSurface, { aspectRatio: MAP_VIEW_BOX.width / MAP_VIEW_BOX.height, minHeight: compact ? 206 : 232, maxHeight: compact ? 244 : 300 }]}>
      {Platform.OS !== 'web' ? <View pointerEvents="none" style={{
        width: MAP_VIEW_BOX.width * scale, height: MAP_VIEW_BOX.height * scale,
        left: (layout.width - MAP_VIEW_BOX.width * scale) / 2,
        top: (layout.height - MAP_VIEW_BOX.height * scale) / 2,
      }}>
        {edgeGeometry.map(({ edge, points, middle }) => {
          const minutes = roadMinutes(edge, mobility);
          const color = minutes === null ? MAP_COLORS.danger : routeEdgeIds.includes(edge.id) ? MAP_COLORS.active : MAP_COLORS.edge;
          return <React.Fragment key={edge.id}>
            {points.slice(1).map((end, index) => {
              const start = points[index];
              const dx = end.x - start.x;
              const dy = end.y - start.y;
              const length = Math.hypot(dx, dy) * scale;
              return <View key={index} style={{
                position: 'absolute', height: 2, backgroundColor: color, width: length,
                left: (start.x + end.x) * scale / 2 - length / 2, top: (start.y + end.y) * scale / 2,
                transform: [{ rotate: Math.atan2(dy, dx) + 'rad' }],
              }} />;
            })}
            <Text style={{ position: 'absolute', left: middle.x * scale - 20, top: middle.y * scale - 7,
              width: 40, textAlign: 'center', color: MAP_COLORS.text, backgroundColor: MAP_COLORS.ground, fontSize: 10 }}>
              {minutes === null ? '封路' : minutes + '分'}
            </Text>
          </React.Fragment>;
        })}
        {campus.nodes.map(node => {
          const point = nodePoints.get(node.id)!;
          const selected = [currentNodeId, selectedNodeId, connectFromNodeId, ...routeNodeIds].includes(node.id);
          return <Text key={node.id} numberOfLines={2} style={{
            position: 'absolute', left: point.x * scale - 30, top: point.y * scale - 10,
            width: 60, textAlign: 'center', fontSize: 10, backgroundColor: MAP_COLORS.node,
            color: node.id === alertNodeId ? MAP_COLORS.danger : selected ? MAP_COLORS.active : MAP_COLORS.text,
          }}>{codeFor(node.code)}{'\n'}{shortNameFor(node.name)}</Text>;
        })}
      </View> : <svg width="100%" height="100%" viewBox={`0 0 ${MAP_VIEW_BOX.width} ${MAP_VIEW_BOX.height}`} preserveAspectRatio="xMidYMid meet">
        <defs>
          <pattern id={isoGridId} width="32" height="16" patternUnits="userSpaceOnUse">
            <path d="M0 0L32 16M32 0L0 16" fill="none" stroke="#465258" strokeWidth="0.55" />
          </pattern>
          <pattern id={flatGridId} width="24" height="24" patternUnits="userSpaceOnUse">
            <path d="M24 0H0V24" fill="none" stroke="#465258" strokeWidth="0.5" />
          </pattern>
        </defs>
        <rect x={0} y={0} width={380} height={240} fill={MAP_COLORS.ground} />
        {mapView === '2d'
          ? <rect x={5} y={11} width={370} height={218} fill={`url(#${flatGridId})`} stroke="#58666B" strokeWidth={1} />
          : <polygon points={[{ x: 24, y: 24 }, { x: 376, y: 24 }, { x: 376, y: 196 }, { x: 24, y: 196 }].map((point) => {
              const mapped = projectIso(point.x, point.y);
              return `${mapped.x},${mapped.y}`;
            }).join(' ')} fill={`url(#${isoGridId})`} stroke="#6D797B" strokeWidth={1} />}
        {edgeGeometry.map(({ edge, points }) => {
          const active = routeEdgeIds.includes(edge.id);
          const blocked = roadMinutes(edge, mobility) === null;
          const path = pathData(points);
          return <g key={edge.id} onClick={() => onEdgePress?.(edge)} role="button" aria-label={`${edge.label}，${edge.attr === 'stairs' ? '台阶近道' : blocked ? '封路' : '道路'}`}>
            <path d={path} fill="none" stroke="#0B0D0F" strokeWidth={14} strokeLinecap="square" />
            <path d={path} fill="none" stroke={blocked ? MAP_COLORS.danger : active ? MAP_COLORS.active : MAP_COLORS.edge}
              strokeWidth={active ? 3.6 : 2} strokeDasharray={blocked ? '6 4' : undefined} strokeLinecap="square" />
            <path d={path} fill="none" stroke="transparent" strokeWidth={16} />
          </g>;
        })}
        {mapView === '2d' && edgeGeometry.map(({ edge, middle }) => {
          const minutes = roadMinutes(edge, mobility);
          const label = edge.attr === 'stairs' ? (minutes === null ? '仅步行' : `仅步行 · ${minutes}′`) : minutes === null ? '× 封路' : `${minutes}′`;
          const width = Math.max(28, Math.min(70, Array.from(label).length * 5.7 + 12));
          return <g key={`${edge.id}-label`} onClick={() => onEdgePress?.(edge)}>
            <rect x={middle.x - width / 2} y={middle.y - 7} width={width} height={14} fill={MAP_COLORS.edgeLabelBackground} stroke={minutes === null ? MAP_COLORS.danger : '#576469'} strokeWidth={0.7} />
            <text x={middle.x} y={middle.y + 3} textAnchor="middle" fill={minutes === null ? '#FF9279' : MAP_COLORS.edgeLabel} fontSize={8.6} fontWeight="700">{label}</text>
          </g>;
        })}
        {mapView === '2.5d' && edgeGeometry.filter(({ edge }) => roadMinutes(edge, mobility) === null).map(({ edge, middle }) =>
          <g key={`${edge.id}-barrier`} onClick={() => onEdgePress?.(edge)}>
            <rect x={middle.x - 6} y={middle.y - 3} width={12} height={6} fill="#101416" stroke={MAP_COLORS.danger} strokeWidth={0.8} />
            <path d={`M${middle.x - 5} ${middle.y + 2}L${middle.x - 2} ${middle.y - 2}M${middle.x} ${middle.y + 2}L${middle.x + 3} ${middle.y - 2}M${middle.x + 5} ${middle.y + 2}L${middle.x + 6} ${middle.y}`} stroke="#FF8066" strokeWidth={1.3} />
          </g>)}
        {sortNodesByIsoDepth(campus.nodes.filter((node) => mapNodeIds.has(node.id))).map((node) => {
          const point = nodePoints.get(node.id) ?? mapPoint(node.x, node.y, mapView);
          const isCurrent = node.id === currentNodeId;
          const isAlert = node.id === alertNodeId;
          const isSelected = node.id === selectedNodeId;
          const isConnectSource = node.id === connectFromNodeId;
          const isActive = routeNodeIds.includes(node.id);
          if (mapView === '2d') {
            const width = Math.max(43, codeFor(node.code).length * 5.2 + 12);
            return <g key={node.id} onClick={() => onNodePress?.(node)} role="button" aria-label={`${node.code} ${node.name}`}>
              <rect x={point.x - width / 2} y={point.y - 8} width={width} height={17} fill={isAlert ? '#391C19' : isSelected || isConnectSource ? MAP_COLORS.selected : MAP_COLORS.node}
                stroke={isAlert ? MAP_COLORS.danger : isSelected || isConnectSource ? MAP_COLORS.active : isActive ? MAP_COLORS.active : '#A8B2AE'} strokeWidth={isCurrent || isAlert ? 1.8 : 1} />
              <text x={point.x} y={point.y + 2.4} textAnchor="middle" fill={isSelected || isConnectSource ? '#141517' : MAP_COLORS.text} fontSize={8.3} fontWeight="800">{codeFor(node.code)}</text>
              <text x={point.x} y={point.y + 25} textAnchor="middle" fill={isAlert ? '#FF947E' : MAP_COLORS.text} fontSize={9.5} fontWeight="600">{shortNameFor(node.name)}</text>
              <rect x={point.x - width / 2 - 2} y={point.y - 12} width={width + 4} height={42} fill="#FFFFFF" opacity={0.01} />
              {(isCurrent || isAlert || isSelected) && <g pointerEvents="none"><circle cx={point.x} cy={point.y} r={14} fill="none" stroke={isAlert ? MAP_COLORS.danger : MAP_COLORS.active} strokeWidth={1} strokeDasharray="8 4" />
                <path d={`M${point.x - 18} ${point.y}h8m20 0h-8m-2-10v6m0 8v6`} stroke={isAlert ? MAP_COLORS.danger : MAP_COLORS.active} strokeWidth={1} /></g>}
            </g>;
          }
          const faces = buildIsoBuildingGeometry(node);
          const highest = Math.min(...faces.flatMap((face) => face.points.map((vertex) => vertex.y)));
          const label = `${codeFor(node.code)} ${shortNameFor(node.name)}`;
          const labelWidth = Math.min(69, Math.max(43, Array.from(label).length * 4.4 + 9));
          return <g key={node.id} onClick={() => onNodePress?.(node)} role="button" aria-label={`${node.code} ${node.name}`}>
            {faces.map((face, index) => <polygon key={`${node.id}-face-${index}`} points={face.points.map((vertex) => `${vertex.x.toFixed(2)},${vertex.y.toFixed(2)}`).join(' ')}
              fill={face.fill} stroke="#354148" strokeWidth={0.42} />)}
            <rect x={point.x - 22} y={highest - 3} width={44} height={highest < point.y - 26 ? point.y - highest + 14 : 20} fill="transparent" />
            <rect x={point.x - labelWidth / 2} y={highest - 16} width={labelWidth} height={13}
              fill={isAlert ? '#321916' : isSelected || isConnectSource ? MAP_COLORS.active : '#14191CEB'}
              stroke={isAlert ? MAP_COLORS.danger : isCurrent || isActive ? MAP_COLORS.active : '#606B6D'} strokeWidth={0.75} />
            <text x={point.x} y={highest - 7} textAnchor="middle" fill={isSelected || isConnectSource ? '#141517' : isAlert ? '#FF947E' : MAP_COLORS.text} fontSize={7.8} fontWeight="800">{label}</text>
            {(isCurrent || isAlert || isSelected) && <g pointerEvents="none" transform={`translate(${point.x} ${point.y - 15})`}>
              <circle r={11} fill="none" stroke={isAlert ? MAP_COLORS.danger : MAP_COLORS.active} strokeWidth={1} strokeDasharray="7 4" />
              <path d="M-15 0h8m14 0h8m-8-14v8m0 12v8" stroke={isAlert ? MAP_COLORS.danger : MAP_COLORS.active} strokeWidth={1.1} />
            </g>}
          </g>;
        })}
      </svg>}
    </View>
    <View style={canvasStyles.footer}>
      <Text style={canvasStyles.footerCount}>{String(campus.nodes.length).padStart(2, '0')} NODES │ {String(campus.edges.length).padStart(2, '0')} LINKS</Text>
      <Text style={[canvasStyles.footerMinutes, { color: effectiveMinutes === null ? MAP_COLORS.danger : MAP_COLORS.active }]}>
        {effectiveMinutes === null ? '路线中断' : `${Math.ceil(effectiveMinutes)} 分钟`}
      </Text>
    </View>
    <Text accessibilityRole="text" style={[canvasStyles.modeText, { color: theme.muted }]}>
      {interactionMode === 'place' ? '点空白处落位建筑' : interactionMode === 'move' ? '先选建筑，再点目标位置' : interactionMode === 'connect' ? '依次点选两栋建筑' : mapView === '2d' ? '路段标注当前通行方式耗时' : '等轴测沙盘 · 高亮路线已生效'}
    </Text>
  </View>;
}

export function BuildingModelPreview({ kind, w, d, h }: Dimensions & { kind: BuildingKind }) {
  const previewId = React.useId().replace(/:/g, '');
  const previewGridId = `preview-iso-grid-${previewId}`;
  const node: CampusNodeV2 = React.useMemo(() => ({ id: 'preview', name: '预览', code: `${({ teaching: 'ED', dorm: 'DM', library: 'LB', canteen: 'FD', depot: 'PK' } as const)[kind]}-00`, kind, x: 200, y: 110, w, d, h, open: '', peakQueue: '', aliases: [] }), [kind, w, d, h]);
  if (Platform.OS !== 'web') {
    return <Text style={{ color: MAP_COLORS.text }}>{node.code} · {w} × {d} × {h}</Text>;
  }
  const faces = buildIsoBuildingGeometry(node);
  return <svg width="100%" height="100%" viewBox="115 70 150 112" preserveAspectRatio="xMidYMid meet">
    <defs><pattern id={previewGridId} width="20" height="10" patternUnits="userSpaceOnUse"><path d="M0 0L20 10M20 0L0 10" fill="none" stroke="#3C474B" strokeWidth={0.6} /></pattern></defs>
    <rect x={115} y={70} width={150} height={112} fill="#14191C" />
    <polygon points={[{ x: 132, y: 125 }, { x: 200, y: 91 }, { x: 256, y: 124 }, { x: 188, y: 158 }].map(({ x, y }) => `${x},${y}`).join(' ')} fill={`url(#${previewGridId})`} stroke="#58666B" strokeWidth={1} />
    <g transform="translate(10 0)">{faces.map((face, index) => <polygon key={index} points={face.points.map((point) => `${point.x},${point.y}`).join(' ')} fill={face.fill} stroke="#354148" strokeWidth={0.42} />)}</g>
  </svg>;
}

type CampusMapEditorProps = {
  campus: CampusProfileV2;
  mobility: MobilityProfile;
  mapView: MapViewMode;
  onMapViewChange: (view: MapViewMode) => Promise<void>;
  onCampusChange: (campus: CampusProfileV2) => Promise<void>;
};

type EditorTool = 'view' | 'move' | 'place' | 'connect';
type Dimensions = Pick<CampusNodeV2, 'w' | 'd' | 'h'>;
type BuildingFormData = Pick<CampusNodeV2, 'name' | 'code' | 'kind' | 'w' | 'd' | 'h'> & { aliasText: string };
const editorTools: readonly [EditorTool, string, SlotgridIconName][] = [
  ['view', '查看 / 点路障', 'map'], ['move', '改建筑位置', 'pin'],
  ['place', '＋ 新建建筑', 'plan'], ['connect', '手动连 / 断路', 'route'],
];
const editorModels: Record<BuildingKind, { label: string; base: Dimensions }> = {
  teaching: { label: '教学楼', base: { w: 23, d: 14, h: 26 } },
  dorm: { label: '宿舍', base: { w: 21, d: 14, h: 26 } },
  library: { label: '图书馆', base: { w: 22, d: 16, h: 24 } },
  canteen: { label: '食堂', base: { w: 23, d: 15, h: 14 } },
  depot: { label: '驿站', base: { w: 19, d: 13, h: 13 } },
};
const editorDimensions = [
  { axis: 'w', label: '宽 W', min: 8, max: 32 },
  { axis: 'd', label: '深 D', min: 7, max: 23 },
  { axis: 'h', label: '高 H', min: 7, max: 38 },
] as const;
const editorPresets: readonly BuildingSizePreset[] = ['S', 'M', 'L'];
const editorEdgeLabels: Record<EdgeAttr, string> = { normal: '常规', blocked: '封路', stairs: '台阶' };

function editorModelSize(kind: BuildingKind, preset: BuildingSizePreset): Dimensions {
  const size = { ...editorModels[kind].base };
  for (const { axis, min, max } of editorDimensions) {
    size[axis] = Math.max(min, Math.min(max, Math.round(size[axis] * BUILDING_SIZE_PRESETS[preset])));
  }
  return size;
}

function editorDraft(node?: CampusNodeV2): BuildingFormData {
  if (!node) return { name: '', code: '', aliasText: '', kind: 'teaching', ...editorModelSize('teaching', 'M') };
  const { name, code, kind, w, d, h } = node;
  return { name, code, kind, w, d, h, aliasText: node.aliases.join('、') };
}

function editorPoint(x: number, y: number) {
  return {
    x: Math.max(24, Math.min(376, Math.round(x / 4) * 4)),
    y: Math.max(24, Math.min(196, Math.round(y / 4) * 4)),
  };
}

function editorAliases(text: string): string[] {
  return [...new Set(text.split(/[、,，;；\n]/).map((value) => value.trim()).filter(Boolean))];
}

function EditorButton({ title, onPress, selected, disabled, danger, icon, wide, accessibilityLabel }: {
  title: string; onPress: () => void; selected?: boolean; disabled?: boolean;
  danger?: boolean; icon?: SlotgridIconName; wide?: boolean; accessibilityLabel?: string;
}) {
  const theme = useThemeTokens();
  const color = selected ? theme.tabActiveFg : danger ? theme.danger : theme.ink;
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? title}
    accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [editorStyles.button, wide && editorStyles.wideButton, {
      opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
      backgroundColor: selected ? theme.tabActiveBg : theme.panel,
      borderColor: selected ? theme.tabActiveBg : theme.borderOuter,
    }]}>
    {icon && <SlotgridIcon name={icon} size={16} color={color} />}
    <Text style={[editorStyles.buttonText, { color }]}>{title}</Text>
  </Pressable>;
}

function EditorToggle({ title, enabled, onPress }: { title: string; enabled: boolean; onPress: () => void }) {
  const theme = useThemeTokens();
  return <Pressable accessibilityRole="switch" accessibilityState={{ checked: enabled }}
    accessibilityLabel={title} onPress={onPress} style={editorStyles.toggle}>
    <View style={[editorStyles.check, { borderColor: theme.borderOuter, backgroundColor: enabled ? theme.tabActiveBg : theme.panel }]}>
      {enabled && <SlotgridIcon name="check" size={14} color={theme.tabActiveFg} />}
    </View>
    <Text style={[editorStyles.copy, { color: theme.ink }]}>{title}</Text>
  </Pressable>;
}

function EditorField({ title, value, onChange, placeholder }: {
  title: string; value: string; onChange: (value: string) => void; placeholder?: string;
}) {
  const theme = useThemeTokens();
  return <View style={editorStyles.field}>
    <Text style={[editorStyles.label, { color: theme.muted }]}>{title}</Text>
    <TextInput value={value} onChangeText={onChange} autoCorrect={false} accessibilityLabel={title}
      placeholder={placeholder} placeholderTextColor={theme.muted}
      style={[editorStyles.input, { backgroundColor: theme.paper, color: theme.ink, borderColor: theme.borderOuter }]} />
  </View>;
}

function BuildingForm({ initial, existing, autoConnect, onAutoConnectChange, onClose, onSubmit, onDelete, canDelete }: {
  initial: BuildingFormData; existing: boolean; autoConnect: boolean; onAutoConnectChange: () => void;
  onClose: () => void; onSubmit: (draft: BuildingFormData) => void; onDelete: () => void; canDelete: boolean;
}) {
  const theme = useThemeTokens();
  const insets = useSafeAreaInsets();
  const [draft, setDraft] = React.useState(initial);
  const [fine, setFine] = React.useState(false);
  const [error, setError] = React.useState('');
  const preset = editorPresets.find((candidate) => {
    const dimensions = editorModelSize(draft.kind, candidate);
    return editorDimensions.every(({ axis }) => dimensions[axis] === draft[axis]);
  });
  function submit() {
    try {
      if (!draft.name.trim()) throw new Error('请填写建筑名称。');
      if (existing && !draft.code.trim()) throw new Error('请填写建筑编号。');
      onSubmit({ ...draft, name: draft.name.trim(), code: draft.code.trim() });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '请检查建筑资料。');
    }
  }
  return <Modal visible transparent animationType="none" onRequestClose={onClose}>
    <KeyboardAvoidingView style={[editorStyles.scrim, { paddingTop: insets.top }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={[editorStyles.sheet, { backgroundColor: theme.panel, borderColor: theme.borderOuter, paddingBottom: Math.max(insets.bottom, 8) }]}>
        <View style={[editorStyles.sheetHeading, { borderBottomColor: theme.borderOuter }]}>
          <Text accessibilityRole="header" style={[editorStyles.heading, { color: theme.ink }]}>{existing ? '编辑建筑' : '新建建筑'}</Text>
          <EditorButton title="取消" onPress={onClose} />
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={editorStyles.sheetBody}>
          <View style={editorStyles.spec}>
            <View style={[editorStyles.preview, { backgroundColor: theme.recess, borderColor: theme.line }]}>
              <BuildingModelPreview kind={draft.kind} w={draft.w} d={draft.d} h={draft.h} />
            </View>
            <View style={editorStyles.specFields}>
              <EditorField title="建筑名称" value={draft.name} onChange={(name) => setDraft({ ...draft, name })} placeholder="输入建筑名" />
              <EditorField title="建筑编号" value={draft.code} onChange={(code) => setDraft({ ...draft, code })} placeholder="自动编号" />
            </View>
          </View>
          <EditorField title="别名" value={draft.aliasText} onChange={(aliasText) => setDraft({ ...draft, aliasText })} placeholder="多个别名用顿号分隔" />
          <View style={editorStyles.group}>
            <Text style={[editorStyles.label, { color: theme.muted }]}>建筑构型</Text>
            <View style={editorStyles.row}>{(Object.keys(editorModels) as BuildingKind[]).map((kind) =>
              <EditorButton key={kind} title={editorModels[kind].label} selected={kind === draft.kind}
                onPress={() => setDraft({ ...draft, kind, ...editorModelSize(kind, preset ?? 'M') })} />)}</View>
          </View>
          <View style={editorStyles.group}>
            <Text style={[editorStyles.label, { color: theme.muted }]}>模型尺寸</Text>
            <View style={editorStyles.row}>{editorPresets.map((size) =>
              <EditorButton key={size} title={size} selected={size === preset} accessibilityLabel={'模型尺寸 ' + size}
                onPress={() => setDraft({ ...draft, ...editorModelSize(draft.kind, size) })} />)}</View>
          </View>
          <View style={[editorStyles.fold, { borderColor: theme.line }]}>
            <Pressable onPress={() => setFine(!fine)} accessibilityRole="button" accessibilityState={{ expanded: fine }} style={editorStyles.foldHeading}>
              <Text style={[editorStyles.label, { color: theme.ink }]}>精细尺寸 W / D / H</Text>
              <Text style={[editorStyles.readout, { color: theme.muted }]}>{draft.w} × {draft.d} × {draft.h}　{fine ? '−' : '＋'}</Text>
            </Pressable>
            {fine && editorDimensions.map(({ axis, label, min, max }) => <View key={axis} style={editorStyles.stepRow}>
              <Text style={[editorStyles.stepTitle, { color: theme.ink }]}>{label}</Text>
              <EditorButton title="−" accessibilityLabel={'减小' + label} disabled={draft[axis] <= min}
                onPress={() => setDraft((current) => ({ ...current, [axis]: Math.max(min, current[axis] - 1) }))} />
              <Text style={[editorStyles.stepValue, { color: theme.ink }]}>{draft[axis]}</Text>
              <EditorButton title="＋" accessibilityLabel={'增大' + label} disabled={draft[axis] >= max}
                onPress={() => setDraft((current) => ({ ...current, [axis]: Math.min(max, current[axis] + 1) }))} />
            </View>)}
          </View>
          {!existing && <EditorToggle title="自动连接最近两栋建筑" enabled={autoConnect} onPress={onAutoConnectChange} />}
          {!!error && <Text accessibilityLiveRegion="polite" style={[editorStyles.copy, { color: theme.danger }]}>{error}</Text>}
          <EditorButton selected title={existing ? '保存建筑' : '选择落位位置'} icon="arrow" onPress={submit} />
          {existing && <EditorButton title={canDelete ? '删除建筑及相连路段' : '校区至少保留两栋建筑'} danger disabled={!canDelete} onPress={onDelete} />}
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  </Modal>;
}

export function CampusMapEditor({ campus, mobility, mapView, onMapViewChange, onCampusChange }: CampusMapEditorProps) {
  const theme = useThemeTokens();
  const [workingCampus, setWorkingCampus] = React.useState(campus);
  const campusRef = React.useRef(campus);
  const publishedRef = React.useRef(campus);
  const campusIdRef = React.useRef(campus.id);
  const persistQueueRef = React.useRef<Promise<void>>(Promise.resolve());
  const [tool, setTool] = React.useState<EditorTool>('view');
  const [selectedNodeId, setSelectedNodeId] = React.useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = React.useState<string | null>(null);
  const [connectFromNodeId, setConnectFromNodeId] = React.useState<string | null>(null);
  const [connectAttr, setConnectAttr] = React.useState<'normal' | 'stairs'>('normal');
  const [autoConnect, setAutoConnect] = React.useState(true);
  const [form, setForm] = React.useState<{ initial: BuildingFormData; existing: boolean } | null>(null);
  const [pendingDraft, setPendingDraft] = React.useState<BuildingFormData | null>(null);
  const [saveError, setSaveError] = React.useState('');
  const [pendingWrites, setPendingWrites] = React.useState(0);

  React.useEffect(() => {
    if (campus.id !== campusIdRef.current) {
      campusIdRef.current = campus.id;
      campusRef.current = campus;
      publishedRef.current = campus;
      setWorkingCampus(campus);
      setTool('view');
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setConnectFromNodeId(null);
      setPendingDraft(null);
      setForm(null);
      setSaveError('');
      return;
    }
    if (campus !== publishedRef.current && campus !== campusRef.current) {
      campusRef.current = campus;
      publishedRef.current = campus;
      setWorkingCampus(campus);
    }
  }, [campus]);

  function persist(next: CampusProfileV2) {
    setPendingWrites((count) => count + 1);
    const task = persistQueueRef.current.catch(() => undefined).then(() => onCampusChange(next));
    persistQueueRef.current = task;
    void task.then(
      () => {
        setPendingWrites((count) => Math.max(0, count - 1));
        setSaveError('');
      },
      (reason: unknown) => {
        setPendingWrites((count) => Math.max(0, count - 1));
        setSaveError(reason instanceof Error ? reason.message : '校园地图保存失败，请重试。');
      },
    );
  }

  function commit(change: (current: CampusProfileV2) => CampusProfileV2) {
    let next: CampusProfileV2;
    try {
      next = change(campusRef.current);
    } catch (reason) {
      setSaveError(reason instanceof Error ? reason.message : '地图修改失败，请检查资料。');
      return null;
    }
    if (next === campusRef.current) return next;
    campusRef.current = next;
    publishedRef.current = next;
    setWorkingCampus(next);
    setSaveError('');
    persist(next);
    return next;
  }

  function getNextCode(source: CampusProfileV2, kind: CampusNodeV2['kind']) {
    const prefix = ({ teaching: 'ED', dorm: 'DM', library: 'LB', canteen: 'FD', depot: 'PK' } as const)[kind];
    let number = 1;
    while (source.nodes.some((node) => node.code === `${prefix}-${String(number).padStart(2, '0')}`)) number += 1;
    return `${prefix}-${String(number).padStart(2, '0')}`;
  }

  function openNewBuilding() {
    const initial = editorDraft();
    initial.code = getNextCode(campusRef.current, initial.kind);
    setForm({ initial, existing: false });
    setSaveError('');
  }

  function openBuilding(node: CampusNodeV2) {
    setSelectedNodeId(node.id);
    setSelectedEdgeId(null);
    setForm({ initial: editorDraft(node), existing: true });
    setSaveError('');
  }

  function changeTool(nextTool: EditorTool) {
    setConnectFromNodeId(null);
    setSelectedEdgeId(null);
    if (nextTool === 'place') {
      openNewBuilding();
      return;
    }
    setPendingDraft(null);
    setTool(nextTool);
    if (nextTool !== 'move') setSelectedNodeId(null);
  }

  function saveForm(draft: BuildingFormData) {
    if (form?.existing) {
      const node = campusRef.current.nodes.find((entry) => entry.id === selectedNodeId);
      if (!node) {
        setSaveError('这栋建筑已不存在，请重新选择。');
        setForm(null);
        return;
      }
      const aliases = editorAliases(draft.aliasText);
      const updated = commit((current) => updateBuildingInCampus(current, node.id, {
        name: draft.name, code: draft.code, kind: draft.kind, w: draft.w, d: draft.d, h: draft.h, aliases,
      }));
      if (updated) setForm(null);
      return;
    }
    setPendingDraft(draft);
    setTool('place');
    setSelectedNodeId(null);
    setConnectFromNodeId(null);
    setForm(null);
    setSaveError('');
  }

  function removeSelectedBuilding() {
    const node = campusRef.current.nodes.find((entry) => entry.id === selectedNodeId);
    if (!node) return;
    if (campusRef.current.nodes.length <= 2) {
      setSaveError('校区至少保留两栋建筑。');
      return;
    }
    Alert.alert('删除建筑', `删除「${node.name}」及其相连路段？`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          if (campusRef.current.nodes.length <= 2) {
            setSaveError('校区至少保留两栋建筑。');
            return;
          }
          const next = commit((current) => removeBuildingFromCampus(current, node.id));
          if (next) {
            setSelectedNodeId(null);
            setForm(null);
            setSaveError('');
          }
        },
      },
    ]);
  }

  function handleNodePress(node: CampusNodeV2) {
    setSaveError('');
    if (tool === 'view') {
      openBuilding(node);
      return;
    }
    if (tool === 'move') {
      setSelectedNodeId(node.id);
      setSelectedEdgeId(null);
      return;
    }
    if (tool === 'place') {
      setSaveError('请在地图空白处选择建筑落位位置。');
      return;
    }
    if (!connectFromNodeId) {
      setConnectFromNodeId(node.id);
      setSelectedNodeId(node.id);
      return;
    }
    if (connectFromNodeId === node.id) {
      setConnectFromNodeId(null);
      return;
    }
    const first = connectFromNodeId;
    const next = commit((current) => toggleEdgeBetweenNodes(current, first, node.id, connectAttr));
    if (next) {
      setConnectFromNodeId(null);
      setSelectedNodeId(node.id);
    }
  }

  function handleEdgePress(edge: CampusEdgeV2) {
    setSaveError('');
    setSelectedEdgeId(edge.id);
    if (tool === 'view') {
      const nextAttr = edge.attr === 'blocked' ? 'normal' : 'blocked';
      commit((current) => setEdgeAttr(current, edge.id, nextAttr));
    }
  }

  function handleCanvasPress(x: number, y: number) {
    const point = editorPoint(x, y);
    setSaveError('');
    if (tool === 'place' && pendingDraft) {
      const tooClose = campusRef.current.nodes.some((node) => Math.hypot(node.x - point.x, node.y - point.y) < 20);
      if (tooClose) {
        setSaveError('落位位置太靠近现有建筑，请选择另一处空地。');
        return;
      }
      const draft = pendingDraft;
      const existingIds = new Set(campusRef.current.nodes.map((node) => node.id));
      const next = commit((current) => {
        let updated = addBuildingToCampus(current, {
          name: draft.name,
          kind: draft.kind,
          x: point.x,
          y: point.y,
          w: draft.w,
          d: draft.d,
          h: draft.h,
          aliases: editorAliases(draft.aliasText),
        }, { autoConnectNearest: autoConnect ? 2 : 0 });
        const created = updated.nodes.find((node) => !current.nodes.some((entry) => entry.id === node.id));
        if (created && draft.code && created.code !== draft.code) {
          updated = updateBuildingInCampus(updated, created.id, { code: draft.code });
        }
        return updated;
      });
      if (next) {
        const created = next.nodes.find((node) => !existingIds.has(node.id));
        setPendingDraft(null);
        setTool('view');
        if (created) setSelectedNodeId(created.id);
      }
      return;
    }
    if (tool === 'move' && selectedNodeId) {
      commit((current) => moveBuildingInCampus(current, selectedNodeId, point.x, point.y));
    }
  }

  function nudgeSelected(dx: number, dy: number) {
    if (!selectedNodeId) return;
    const node = campusRef.current.nodes.find((entry) => entry.id === selectedNodeId);
    if (!node) return;
    const point = editorPoint(node.x + dx, node.y + dy);
    commit((current) => moveBuildingInCampus(current, selectedNodeId, point.x, point.y));
  }

  function changeSelectedEdge(attr: EdgeAttr) {
    if (!selectedEdgeId) return;
    commit((current) => setEdgeAttr(current, selectedEdgeId, attr));
  }

  function changeMapView(view: MapViewMode) {
    void onMapViewChange(view).catch((reason: unknown) => {
      setSaveError(reason instanceof Error ? reason.message : '地图视图切换失败。');
    });
  }

  const selectedNode = workingCampus.nodes.find((node) => node.id === selectedNodeId) ?? null;
  const selectedEdge = workingCampus.edges.find((edge) => edge.id === selectedEdgeId) ?? null;
  const fromNode = workingCampus.nodes.find((node) => node.id === connectFromNodeId);

  return <View style={[editorStyles.container, { backgroundColor: theme.paper, borderColor: theme.line }]}>
    <View style={editorStyles.titleRow}>
      <View style={editorStyles.titleCopy}>
        <Text style={[editorStyles.eyebrow, { color: theme.muted }]}>03 / CAMPUS TOPOLOGY</Text>
        <Text accessibilityRole="header" style={[editorStyles.title, { color: theme.ink }]}>校园建图</Text>
      </View>
      <Text numberOfLines={1} style={[editorStyles.campusCode, { color: theme.muted }]}>{workingCampus.short}</Text>
    </View>
    <View style={editorStyles.tools}>
      {editorTools.map(([id, title, icon]) => <View key={id} style={editorStyles.toolCell}>
        <EditorButton title={title} icon={icon} selected={(id === 'place' && tool === 'place') || id === tool}
          onPress={() => changeTool(id)} wide />
      </View>)}
    </View>
    {tool === 'connect' && <View style={editorStyles.controlRow}>
      <Text style={[editorStyles.copy, { color: theme.muted }]}>{fromNode ? `起点 ${fromNode.code} · 选择另一栋建筑` : '依次点选两栋建筑连路或断路'}</Text>
      <EditorButton title={connectAttr === 'stairs' ? '新路含台阶' : '常规路段'} selected={connectAttr === 'stairs'}
        onPress={() => setConnectAttr((current) => current === 'stairs' ? 'normal' : 'stairs')} />
    </View>}
    {tool === 'move' && <View style={editorStyles.controlRow}>
      <Text numberOfLines={1} style={[editorStyles.copy, { color: theme.muted, flex: 1 }]}>
        {selectedNode ? `已选 ${selectedNode.code} · 点地图空地移动或用步进键微调` : '点选建筑后点地图目标位置'}
      </Text>
      <EditorButton title="↑" accessibilityLabel="向上移动" disabled={!selectedNode} onPress={() => nudgeSelected(0, -4)} />
      <EditorButton title="↓" accessibilityLabel="向下移动" disabled={!selectedNode} onPress={() => nudgeSelected(0, 4)} />
      <EditorButton title="←" accessibilityLabel="向左移动" disabled={!selectedNode} onPress={() => nudgeSelected(-4, 0)} />
      <EditorButton title="→" accessibilityLabel="向右移动" disabled={!selectedNode} onPress={() => nudgeSelected(4, 0)} />
    </View>}
    <CampusTopologyCanvas campus={workingCampus} mobility={mobility} mapView={mapView} onMapViewChange={changeMapView}
      interactionMode={tool} selectedNodeId={selectedNodeId} connectFromNodeId={connectFromNodeId}
      onNodePress={handleNodePress} onEdgePress={handleEdgePress} onCanvasPress={handleCanvasPress} />
    {tool === 'view' && selectedEdge && <View style={[editorStyles.edgePanel, { borderColor: theme.line, backgroundColor: theme.panel }]}>
      <Text style={[editorStyles.edgeTitle, { color: theme.ink }]}>{selectedEdge.label || '已选路段'} · {editorEdgeLabels[selectedEdge.attr]}</Text>
      <View style={editorStyles.row}>
        <EditorButton title="常规" selected={selectedEdge.attr === 'normal'} onPress={() => changeSelectedEdge('normal')} />
        <EditorButton title="封路" danger={selectedEdge.attr === 'blocked'} selected={selectedEdge.attr === 'blocked'} onPress={() => changeSelectedEdge('blocked')} />
        <EditorButton title="台阶" selected={selectedEdge.attr === 'stairs'} onPress={() => changeSelectedEdge('stairs')} />
      </View>
    </View>}
    {tool === 'place' && pendingDraft && <View style={[editorStyles.placeNotice, { backgroundColor: theme.signal }]}>
      <Text style={[editorStyles.placeText, { color: theme.onSignal }]}>点地图空白处放置 {pendingDraft.code} · {pendingDraft.name}</Text>
      <EditorButton title="取消" onPress={() => { setPendingDraft(null); setTool('view'); }} />
    </View>}
    {!!saveError && <Text accessibilityLiveRegion="polite" style={[editorStyles.error, { color: theme.danger }]}>{saveError}</Text>}
    <Text accessibilityLiveRegion="polite" style={[editorStyles.saveState, { color: theme.muted }]}>
      {pendingWrites > 0 ? '正在保存校园地图…' : saveError ? '修改已保留在当前编辑中' : '编辑自动保存到当前校区'}
    </Text>
    {form && <BuildingForm initial={form.initial} existing={form.existing} autoConnect={autoConnect}
      onAutoConnectChange={() => setAutoConnect((value) => !value)} onClose={() => setForm(null)}
      onSubmit={saveForm} canDelete={workingCampus.nodes.length > 2} onDelete={removeSelectedBuilding} />}
  </View>;
}

const canvasStyles = StyleSheet.create({
  frame: { width: '100%', gap: 7 },
  caption: { minHeight: 38, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 },
  captionTitle: { flex: 1, color: MAP_COLORS.text, fontSize: 11, lineHeight: 15, fontWeight: '800' },
  viewSwitch: { flexDirection: 'row', borderWidth: 1, borderColor: '#687477' },
  viewButton: { minHeight: 32, justifyContent: 'center', paddingHorizontal: 7, borderRightWidth: 1, borderRightColor: '#687477', backgroundColor: '#182024' },
  viewButtonSelected: { backgroundColor: MAP_COLORS.active },
  viewButtonText: { color: MAP_COLORS.text, fontSize: 9, lineHeight: 13, fontWeight: '800' },
  viewButtonTextSelected: { color: '#141517' },
  mapSurface: { width: '100%', aspectRatio: MAP_VIEW_BOX.width / MAP_VIEW_BOX.height, minHeight: 232, maxHeight: 300, overflow: 'hidden', borderWidth: 1, borderColor: '#687477', backgroundColor: MAP_COLORS.ground },
  footer: { minHeight: 23, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 },
  footerCount: { color: MAP_COLORS.text, flexShrink: 1, fontSize: 9, lineHeight: 13, fontWeight: '800', letterSpacing: 0.65 },
  footerMinutes: { flexShrink: 0, fontSize: 10, lineHeight: 14, fontWeight: '900', fontVariant: ['tabular-nums'] },
  modeText: { fontSize: 10, lineHeight: 14 },
});

const editorStyles = StyleSheet.create({
  container: { width: '100%', maxWidth: 720, alignSelf: 'center', borderWidth: 1, padding: 10, gap: 10 },
  titleRow: { minHeight: 42, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  titleCopy: { flex: 1, gap: 2 },
  eyebrow: { fontSize: 9, fontWeight: '800', letterSpacing: 1.1 },
  title: { fontSize: 18, fontWeight: '900', letterSpacing: 0.2 },
  campusCode: { maxWidth: '42%', fontSize: 10, fontWeight: '800', letterSpacing: 0.7 },
  tools: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  toolCell: { width: '48%', flexGrow: 1, minWidth: 138 },
  button: { minHeight: 40, paddingHorizontal: 9, borderWidth: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  wideButton: { width: '100%', minHeight: 44, paddingHorizontal: 7 },
  buttonText: { fontSize: 12, lineHeight: 16, fontWeight: '800', textAlign: 'center', flexShrink: 1 },
  controlRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  copy: { fontSize: 12, lineHeight: 18, fontWeight: '600' },
  toggle: { minHeight: 42, flexDirection: 'row', alignItems: 'center', gap: 9 },
  check: { width: 21, height: 21, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  field: { flex: 1, gap: 5 },
  label: { fontSize: 11, lineHeight: 15, fontWeight: '800', letterSpacing: 0.3 },
  input: { minHeight: 42, borderWidth: 1, paddingHorizontal: 9, paddingVertical: 7, fontSize: 14 },
  edgePanel: { borderWidth: 1, padding: 9, gap: 8 },
  edgeTitle: { fontSize: 12, lineHeight: 17, fontWeight: '800' },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  placeNotice: { minHeight: 46, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 7, paddingHorizontal: 9 },
  placeText: { flex: 1, fontSize: 12, lineHeight: 17, fontWeight: '800' },
  error: { fontSize: 12, lineHeight: 17, fontWeight: '700' },
  saveState: { fontSize: 10, lineHeight: 14 },
  scrim: { flex: 1, width: '100%', alignItems: 'center', justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.68)' },
  sheet: { width: '100%', maxWidth: 540, maxHeight: '94%', borderWidth: 1, paddingHorizontal: 12, paddingTop: 8, gap: 9 },
  sheetHeading: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderBottomWidth: 1, paddingBottom: 7 },
  heading: { flex: 1, fontSize: 17, fontWeight: '900' },
  sheetBody: { gap: 11, paddingTop: 9, paddingBottom: 12 },
  spec: { flexDirection: 'row', alignItems: 'stretch', gap: 9 },
  preview: { width: 118, minHeight: 120, borderWidth: 1, padding: 3 },
  specFields: { flex: 1, justifyContent: 'center', gap: 8 },
  group: { gap: 6 },
  fold: { borderWidth: 1, paddingHorizontal: 8, paddingBottom: 6 },
  foldHeading: { minHeight: 40, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 },
  readout: { fontSize: 11, fontWeight: '700' },
  stepRow: { minHeight: 43, flexDirection: 'row', alignItems: 'center', gap: 7, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(128,128,128,0.35)' },
  stepTitle: { flex: 1, fontSize: 12, fontWeight: '700' },
  stepValue: { minWidth: 26, fontSize: 13, fontWeight: '900', textAlign: 'center' },
});
