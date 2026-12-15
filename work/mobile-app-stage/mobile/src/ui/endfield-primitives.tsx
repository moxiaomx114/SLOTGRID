import { useEffect, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Animated, Easing, Pressable, ScrollView, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import Reanimated, { Easing as ReanimatedEasing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAppState, useThemeTokens } from '@/src/state/app-state';
import { computeShortestPathV2 } from '@/src/domain/campus-v2';
import type { CampusProfileV2, MobilityProfile } from '@/src/domain/contracts';
import type { ScheduleCourse } from '@/src/domain/schedule-intelligence';
import { Code39Barcode, SlotgridIcon } from './icons';
import { triggerHaptic } from './motion';
import type { ThemeMode } from './theme';
import type { AgentTraceReport } from '@/src/domain/agent-orchestration';

export function AppCommandHeader({ index, module, title, subtitle }: { index: string; module: string; title: string; subtitle?: string }) {
  const insets = useSafeAreaInsets();
  const theme = useThemeTokens();
  const state = useAppState();
  const [telemetryNow, setTelemetryNow] = useState(() => new Date());
  const themeMode = state.themeMode;
  const campusV2 = state.activeCampusV2;
  const mobilityV2 = state.activeMobilityProfile;
  const freeMinutes = getLiveNetFreeMinutes(state.courseCatalog, campusV2, mobilityV2, telemetryNow);
  useEffect(() => {
    const timer = setInterval(() => setTelemetryNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return <View style={{ paddingTop: insets.top, backgroundColor: theme.cmdBg }}>
    <View style={styles.command}>
      <View style={[styles.wordmark, { borderColor: theme.cmdMuted }]}>
        <SlotgridIcon name="logo" size={30} color={theme.signal} secondaryColor={theme.cmdBg} />
      </View>
      <View style={styles.commandCopy}>
        <Text style={[styles.wordmarkLabel, { color: theme.cmdFg }]}>SLOTGRID</Text>
        <Text style={[styles.moduleLabel, { color: theme.signal }]}>{'// ' + index + ' ' + module.toUpperCase()}</Text>
        <Text numberOfLines={1} style={[styles.commandTitle, { color: theme.cmdFg }]}>{title}</Text>
      </View>
      <View style={styles.commandActions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={themeMode === 'day' ? '切换夜间主题' : '切换日间主题'}
          onPress={() => {
            triggerHaptic('tap', state.prefsV2.haptic);
            state.setThemeMode(themeMode === 'day' ? 'night' : 'day');
          }}
          style={[styles.themeToggle, { borderColor: theme.cmdMuted }]}
        >
          <SlotgridIcon name={themeMode === 'day' ? 'moon' : 'sun'} size={17} color={theme.cmdFg} secondaryColor={theme.cmdBg} />
        </Pressable>
      </View>
    </View>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.commandTelemetry} accessibilityRole="summary">
      <Text numberOfLines={1} style={[styles.telemetryCopy, { color: theme.cmdFg }]}>{campusV2.short}</Text>
      <Text style={[styles.telemetryDivider, { color: theme.cmdMuted }]}>│</Text>
      <Text numberOfLines={1} style={[styles.telemetryCopy, { color: theme.cmdMuted }]}>{campusV2.nodes.length} NODES</Text>
      <Text style={[styles.telemetryDivider, { color: theme.cmdMuted }]}>│</Text>
      <Text numberOfLines={1} style={[styles.telemetryCopy, { color: theme.cmdMuted }]}>FREE {freeMinutes}M</Text>
      <Text style={[styles.telemetryDivider, { color: theme.cmdMuted }]}>│</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={'切换通行方式，当前' + mobilityV2.name}
        onPress={() => {
          const currentIndex = state.mobilityProfiles.findIndex(({ id }) => id === mobilityV2.id);
          const nextProfile = state.mobilityProfiles[(currentIndex + 1) % state.mobilityProfiles.length];
          if (!nextProfile) return;
          triggerHaptic('tap', state.prefsV2.haptic);
          void state.selectMobilityProfile(nextProfile.id).catch(() => undefined);
        }}
        style={styles.modeToggle}
      >
        <Text style={[styles.telemetryCopy, { color: theme.calB }]}>MODE</Text>
        <Text style={[styles.telemetryCopy, { color: theme.cmdFg }]}>{mobilityV2.short}</Text>
        <SlotgridIcon name="arrow" size={14} color={theme.cmdFg} secondaryColor={theme.cmdBg} />
      </Pressable>
    </ScrollView>
    {subtitle ? <Text numberOfLines={1} style={[styles.commandSubtitle, { color: theme.cmdMuted }]}>{subtitle}</Text> : null}
  </View>;
}

export function TriStrip() {
  return <View accessibilityElementsHidden style={styles.strip} />;
}

function getLiveNetFreeMinutes(courses: ScheduleCourse[], campus: CampusProfileV2, mobility: MobilityProfile, now: Date): number {
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const weekday = ((now.getDay() + 6) % 7) + 1;
  const minute = now.getHours() * 60 + now.getMinutes();
  const today = courses.filter((course) => course.weekdays.includes(weekday) && course.valid_from <= date && course.valid_to >= date)
    .sort((first, second) => first.time - second.time);
  if (!today.length || today.some((course) => course.time <= minute && minute < course.end_time)) return 0;

  const previous = today.filter((course) => course.end_time <= minute).at(-1);
  const next = today.find((course) => course.time > minute);
  if (!previous && next) return Math.max(0, next.time - minute);
  if (!previous || !next) return 0;

  let commute = 0;
  if (previous.delivery !== 'online' && next.delivery !== 'online') {
    const from = findCourseBuilding(campus, previous.place);
    const to = findCourseBuilding(campus, next.place);
    if (!from || !to) return 0;
    const route = computeShortestPathV2(campus, from.id, to.id, mobility);
    if (!route) return 0;
    commute = route.minutes;
  }
  return Math.max(0, next.time - previous.end_time - commute);
}

function findCourseBuilding(campus: CampusProfileV2, place: string) {
  const normalized = place.trim().toLocaleLowerCase();
  return campus.nodes.find((node) => node.name.trim().toLocaleLowerCase() === normalized
    || node.code.trim().toLocaleLowerCase() === normalized
    || node.aliases.some((alias) => alias.trim().toLocaleLowerCase() === normalized));
}

export function HatchBar({ height = 12 }: { height?: number }) {
  const theme = useThemeTokens();
  return <View accessibilityElementsHidden style={[styles.hatchBar, { height, backgroundColor: theme.surfaceAlt }]}>
    {Array.from({ length: 12 }, (_, index) => <View key={index} style={[styles.hatchLine, { backgroundColor: theme.line, transform: [{ rotate: '45deg' }] }]} />)}
  </View>;
}

export function TelemetryStrip({ metrics, highlightIndex = -1 }: { metrics: { label: string; value: string; detail?: string }[]; highlightIndex?: number }) {
  const theme = useThemeTokens();
  return <View style={[styles.telemetry, { borderColor: theme.line }]}>{metrics.map((metric, index) => <View key={`${metric.label}-${index}`} style={[styles.telemetryCell, index > 0 && { borderLeftWidth: 1, borderLeftColor: theme.line }]}>
    <Text numberOfLines={1} style={[styles.telemetryLabel, { color: theme.muted }]}>{metric.label}</Text>
    <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.72} style={[styles.telemetryValue, { color: index === highlightIndex ? theme.onSignal : theme.ink, backgroundColor: index === highlightIndex ? theme.signal : 'transparent', paddingHorizontal: index === highlightIndex ? 4 : 0 }]}>{metric.value}</Text>
    {metric.detail ? <Text numberOfLines={1} style={[styles.telemetryDetail, { color: theme.muted }]}>{metric.detail}</Text> : null}
  </View>)}</View>;
}

export function SegmentBar({
  options,
  value,
  onChange,
}: {
  options: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  const theme = useThemeTokens();
  return <View accessibilityRole="radiogroup" style={[styles.segmentBar, { borderColor: theme.borderOuter, backgroundColor: theme.recess }]}>
    {options.map((option) => {
      const selected = option.value === value;
      return <Pressable
        key={option.value}
        accessibilityRole="radio"
        accessibilityState={{ checked: selected }}
        onPress={() => onChange(option.value)}
        style={[styles.segmentOption, selected && { backgroundColor: theme.tabActiveBg }]}
      >
        <Text numberOfLines={1} style={[styles.segmentLabel, { color: selected ? theme.tabActiveFg : theme.ink }]}>{option.label}</Text>
      </Pressable>;
    })}
  </View>;
}

export function AccordionItem({
  index,
  title,
  open,
  onToggle,
  unread = 0,
  children,
}: {
  index: number;
  title: string;
  open: boolean;
  onToggle: () => void;
  unread?: number;
  children: ReactNode;
}) {
  const theme = useThemeTokens();
  const progress = useSharedValue(open ? 1 : 0);
  const arrowStyle = useAnimatedStyle(() => ({ transform: [{ rotate: 90 * progress.value + 'deg' }] }));

  useEffect(() => {
    progress.value = withTiming(open ? 1 : 0, {
      duration: 230,
      easing: ReanimatedEasing.out(ReanimatedEasing.cubic),
    });
  }, [open, progress]);

  const badgeText = unread > 9 ? '09+' : String(unread).padStart(2, '0');
  return <View style={[styles.accordion, { borderColor: theme.borderOuter, backgroundColor: theme.panel }]}>
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={String(index).padStart(2, '0') + ' / 07 ' + title}
      onPress={onToggle}
      style={[styles.accordionHeader, { backgroundColor: open ? theme.recess : theme.panel }]}
    >
      <Text style={[styles.accordionIndex, { color: theme.muted }]}>{String(index).padStart(2, '0')} / 07</Text>
      <Text style={[styles.accordionTitle, { color: theme.ink }]}>{title}</Text>
      <View style={styles.unreadSlot}>
        {unread > 0 ? <View style={[styles.unreadBadge, { backgroundColor: theme.danger }]}><Text style={styles.unreadText}>{badgeText}</Text></View> : null}
      </View>
      <Reanimated.View style={arrowStyle}><SlotgridIcon name="arrow" size={18} color={theme.ink} secondaryColor={theme.panel} /></Reanimated.View>
    </Pressable>
    {open ? <View style={[styles.accordionBody, { borderTopColor: theme.line }]}>
      <View style={styles.accordionContent}>{children}</View>
    </View> : null}
  </View>;
}

export function EndfieldPlate({ children, style, accent, kicker, status }: { children: ReactNode; style?: StyleProp<ViewStyle>; accent?: 'signal'; kicker?: string; status?: string }) {
  const theme = useThemeTokens();
  return <View style={[styles.plate, { backgroundColor: theme.panel, borderColor: theme.line, borderTopColor: theme.ink, borderLeftColor: accent === 'signal' ? theme.signal : theme.line }, style]}>
    <View pointerEvents="none" style={[styles.plateTab, { backgroundColor: theme.ink }]} />
    <View pointerEvents="none" style={styles.plateCorners}>{(['topLeft', 'topRight', 'bottomLeft', 'bottomRight'] as const).map((corner) => <View key={corner} style={[styles.plateCorner, styles[corner]]}>
      <View style={[styles.cornerHorizontal, { backgroundColor: theme.muted }]} />
      <View style={[styles.cornerVertical, { backgroundColor: theme.muted }]} />
    </View>)}</View>
    {kicker || status ? <View style={styles.plateMeta}>{kicker ? <Text numberOfLines={1} style={[styles.plateKicker, { color: theme.muted }]}>{kicker}</Text> : <View />}{status ? <View style={[styles.statusBadge, { borderColor: theme.line }]}><Text style={[styles.statusText, { color: theme.ink }]}>{status}</Text></View> : null}</View> : null}
    {children}
  </View>;
}

type ButtonVariant = 'primary' | 'ink' | 'secondary' | 'danger';
export function ChamferButton({ title, onPress, variant = 'primary', disabled = false, style }: { title: string; onPress: () => void; variant?: ButtonVariant; disabled?: boolean; style?: StyleProp<ViewStyle> }) {
  const theme = useThemeTokens();
  const animation = useState(() => new Animated.Value(0))[0];
  const [reduceMotion, setReduceMotion] = useState(false);
  useEffect(() => { let active = true; void AccessibilityInfo.isReduceMotionEnabled().then((enabled) => { if (active) setReduceMotion(enabled); }).catch(() => undefined); return () => { active = false; }; }, []);
  const fills: Record<ButtonVariant, string> = { primary: theme.signal, ink: theme.cmdBg, secondary: theme.panel, danger: theme.danger };
  const foreground: Record<ButtonVariant, string> = { primary: theme.onSignal, ink: theme.cmdFg, secondary: theme.ink, danger: theme.onDanger };
  const animate = (pressed: boolean) => Animated.timing(animation, { toValue: pressed ? 1 : 0, duration: reduceMotion ? 0 : 110, easing: Easing.bezier(0.7, 0, 0.2, 1), useNativeDriver: true }).start();
  return <Animated.View style={[{ opacity: animation.interpolate({ inputRange: [0, 1], outputRange: [1, 0.78] }), transform: [{ translateY: animation.interpolate({ inputRange: [0, 1], outputRange: [0, 1] }) }] }]}>
    <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} onPressIn={() => animate(true)} onPressOut={() => animate(false)} style={[styles.button, { backgroundColor: fills[variant], borderColor: variant === 'secondary' ? theme.line : fills[variant] }, disabled && styles.disabled, style]}>
      <Text style={[styles.buttonText, { color: foreground[variant] }]}>{title}</Text><View pointerEvents="none" style={[styles.chamfer, { borderTopColor: variant === 'secondary' ? theme.paper : theme.panel }]} />
    </Pressable>
  </Animated.View>;
}

export function CollapsibleDrawer({ title, children, initiallyOpen = false, count }: { title: string; children: ReactNode; initiallyOpen?: boolean; count?: string }) {
  const [open, setOpen] = useState(initiallyOpen);
  const theme = useThemeTokens();
  const rotation = useSharedValue(initiallyOpen ? 90 : 0);
  const chevronStyle = useAnimatedStyle(() => ({ transform: [{ rotate: rotation.value + 'deg' }] }));
  const toggle = () => {
    const next = !open;
    setOpen(next);
    rotation.value = withTiming(next ? 90 : 0, { duration: 220, easing: ReanimatedEasing.out(ReanimatedEasing.cubic) });
  };
  return <View style={[styles.drawer, { borderColor: theme.line, backgroundColor: theme.panel }]}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={toggle} style={styles.drawerHeader}>
      <View style={[styles.drawerRuler, { backgroundColor: theme.signal }]} /><Text style={[styles.drawerTitle, { color: theme.ink }]}>{title}</Text>
      {count ? <View style={[styles.countBadge, { borderColor: theme.line }]}><Text style={[styles.countText, { color: theme.muted }]}>{count}</Text></View> : null}
      <Reanimated.View style={[styles.drawerChevron, chevronStyle]}><SlotgridIcon name="arrow" size={19} color={theme.ink} secondaryColor={theme.panel} /></Reanimated.View>
    </Pressable>
    {open ? <View style={[styles.drawerBody, { borderTopColor: theme.line }]}>{children}</View> : null}
  </View>;
}

export function AgentTracePanel({ trace, initiallyOpen = false }: { trace: AgentTraceReport; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const theme = useThemeTokens();
  return <View style={[styles.drawer, { borderColor: theme.line, backgroundColor: theme.panel }]}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={styles.drawerHeader}>
      <View style={[styles.drawerRuler, { backgroundColor: theme.signal }]} /><View style={[styles.agentIconFrame, { borderColor: theme.line }]}><SlotgridIcon name="route" size={16} color={theme.ink} secondaryColor={theme.panel} /></View>
      <Text style={[styles.drawerTitle, { color: theme.ink }]}>MULTI-AGENT · 01 总控 → 02 规划 → 03 审计 · {trace.status === 'ok' ? 'PASS' : trace.status === 'blocked' ? 'BLOCKED' : 'REVIEW'}</Text>
      <Text style={[styles.drawerMark, { color: theme.ink, borderColor: theme.line }]}>{open ? '−' : '+'}</Text>
    </Pressable>
    {open ? <View style={[styles.drawerBody, { borderTopColor: theme.line }]}>{trace.steps.map((step, index) => <View key={`${step.roleCode}-${index}`} style={{ flexDirection: 'row', gap: 10, borderLeftWidth: 1, borderLeftColor: theme.line, paddingLeft: 10 }}>
      <View style={[styles.agentIconFrame, { borderColor: theme.line }]}><SlotgridIcon name={agentIconName(step.roleCode)} size={16} color={theme.ink} secondaryColor={theme.panel} /></View>
      <Text style={{ color: theme.signal === '#FFFA00' ? theme.ink : theme.signal, fontFamily: 'Saira', fontWeight: '800' }}>{step.tier}</Text>
      <View style={{ flex: 1, gap: 3 }}><Text style={{ color: theme.ink, fontWeight: '800' }}>{step.roleCode} · {step.roleName}</Text><Text style={{ color: theme.muted, fontSize: 11 }}>{step.engine === 'llm' ? `LLM · ${step.model ?? 'model'} · ${step.latencyMs ?? 0}ms` : 'ENGINE · 确定性'}</Text><Text style={{ color: theme.ink, fontSize: 12, lineHeight: 18 }}>{step.summary}</Text><Text style={{ color: theme.muted, fontSize: 11 }}>{step.detail}</Text></View>
      <Text style={{ color: step.status === 'blocked' ? theme.danger : step.status === 'ok' ? theme.green : theme.amber, fontSize: 10, fontWeight: '800' }}>{step.status.toUpperCase()}</Text>
    </View>)}</View> : null}
  </View>;
}

function agentIconName(role: AgentTraceReport['steps'][number]['roleCode']): 'map' | 'slots' | 'walk' | 'check' | 'route' {
  if (role === 'MAPPER') return 'map';
  if (role === 'SCHEDULE') return 'slots';
  if (role === 'PLANNER') return 'walk';
  if (role === 'AUDITOR') return 'check';
  return 'route';
}

export function RecordBadge({ label, state = 'upcoming' }: { label: string; state?: 'current' | 'complete' | 'upcoming' }) {
  const theme = useThemeTokens(); const current = state === 'current';
  return <View style={[styles.badge, { backgroundColor: current ? theme.signal : theme.cmdBg, borderColor: current ? theme.signal : theme.cmdBg }]}><Text style={[styles.badgeText, { color: current ? theme.onSignal : theme.cmdFg }]}>{label}</Text></View>;
}

export const themeModeToggle = (mode: ThemeMode) => mode === 'day' ? '日间' : '夜间';
export { Code39Barcode };

const styles = StyleSheet.create({
  command: { minHeight: 61, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 9 },
  wordmark: { width: 36, height: 36, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  commandCopy: { flex: 1, gap: 1 },
  wordmarkLabel: { fontFamily: 'Saira', fontSize: 10, fontWeight: '900', letterSpacing: 1.4 },
  moduleLabel: { fontFamily: 'Saira', fontSize: 9, fontWeight: '800', letterSpacing: 1 },
  commandTitle: { fontSize: 14, fontWeight: '800' },
  commandSubtitle: { paddingHorizontal: 14, paddingBottom: 7, fontSize: 11, fontWeight: '600' },
  commandActions: { alignItems: 'flex-end', justifyContent: 'center' },
  themeToggle: { width: 36, height: 36, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  commandTelemetry: { height: 31, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 7 },
  telemetryCopy: { fontFamily: 'Saira', fontSize: 9, fontWeight: '700', letterSpacing: 0.55, fontVariant: ['tabular-nums'] },
  telemetryDivider: { fontSize: 11, fontWeight: '400' },
  modeToggle: { minHeight: 34, flexDirection: 'row', alignItems: 'center', gap: 5 },
  strip: { height: 0, width: '100%' },
  hatchBar: { flexDirection: 'row', overflow: 'hidden', gap: 9 },
  hatchLine: { width: 1, height: 28, opacity: 0.6 },
  telemetry: { flexDirection: 'row', borderTopWidth: 1, borderBottomWidth: 1 },
  telemetryCell: { flex: 1, minWidth: 0, paddingVertical: 9, paddingHorizontal: 5, gap: 3 },
  telemetryLabel: { fontSize: 10, fontWeight: '600' },
  telemetryValue: { alignSelf: 'flex-start', fontFamily: 'Saira', fontSize: 23, fontWeight: '800', fontVariant: ['tabular-nums'] },
  telemetryDetail: { fontSize: 10 },
  plate: { borderTopWidth: 1, borderBottomWidth: 1, borderLeftWidth: 1, padding: 16, gap: 12, position: 'relative' },
  plateTab: { position: 'absolute', left: 0, top: -1, width: 52, height: 4 },
  plateCorners: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  plateCorner: { position: 'absolute', width: 10, height: 10 },
  topLeft: { top: 5, left: 5 },
  topRight: { top: 5, right: 5 },
  bottomLeft: { bottom: 5, left: 5, transform: [{ rotate: '180deg' }] },
  bottomRight: { bottom: 5, right: 5, transform: [{ rotate: '180deg' }] },
  cornerHorizontal: { position: 'absolute', left: 0, top: 0, height: 1, width: 9 },
  cornerVertical: { position: 'absolute', left: 0, top: 0, width: 1, height: 9 },
  plateMeta: { minHeight: 18, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  plateKicker: { fontFamily: 'Saira', fontSize: 10, letterSpacing: 0.8, fontWeight: '700', flexShrink: 1 },
  statusBadge: { borderWidth: 1, paddingHorizontal: 7, paddingVertical: 2 },
  statusText: { fontFamily: 'Saira', fontSize: 10, fontWeight: '800' },
  button: { minHeight: 48, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center', borderWidth: 1, position: 'relative', overflow: 'hidden' },
  buttonText: { fontSize: 15, fontWeight: '800', letterSpacing: 0.15 },
  chamfer: { position: 'absolute', right: 0, bottom: 0, width: 0, height: 0, borderTopWidth: 9, borderLeftWidth: 9, borderLeftColor: 'transparent' },
  disabled: { opacity: 0.45 },
  drawer: { borderWidth: 1 },
  drawerHeader: { minHeight: 52, paddingHorizontal: 10, flexDirection: 'row', alignItems: 'center', gap: 9 },
  drawerRuler: { width: 2, height: 24 },
  drawerTitle: { fontSize: 14, fontWeight: '700', flex: 1 },
  countBadge: { borderWidth: 1, paddingHorizontal: 6, paddingVertical: 3 },
  countText: { fontFamily: 'Saira', fontSize: 10, fontWeight: '700' },
  drawerChevron: { width: 26, height: 26, alignItems: 'center', justifyContent: 'center' },
  drawerMark: { width: 26, height: 26, borderWidth: 1, textAlign: 'center', textAlignVertical: 'center', fontFamily: 'Saira', fontSize: 18 },
  drawerBody: { padding: 13, paddingTop: 12, gap: 12, borderTopWidth: 1 },
  agentIconFrame: { width: 26, height: 26, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  badge: { minWidth: 38, height: 28, paddingHorizontal: 6, alignItems: 'center', justifyContent: 'center', borderWidth: 1 },
  badgeText: { fontFamily: 'Saira', fontSize: 11, fontWeight: '800', fontVariant: ['tabular-nums'] },
  segmentBar: { minHeight: 48, flexDirection: 'row', borderWidth: 1, padding: 2, gap: 2 },
  segmentOption: { flex: 1, minWidth: 0, minHeight: 42, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 5 },
  segmentLabel: { fontSize: 12, fontWeight: '700', textAlign: 'center' },
  accordion: { borderWidth: 1, overflow: 'hidden' },
  accordionHeader: { minHeight: 62, paddingHorizontal: 10, paddingVertical: 9, flexDirection: 'row', alignItems: 'center', gap: 7 },
  accordionIndex: { width: 48, fontFamily: 'Saira', fontSize: 9, fontWeight: '800', letterSpacing: 0.3 },
  accordionTitle: { flex: 1, flexShrink: 1, fontSize: 13, lineHeight: 19, fontWeight: '700' },
  unreadSlot: { width: 27, alignItems: 'center', justifyContent: 'center' },
  unreadBadge: { minWidth: 22, height: 18, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 3 },
  unreadText: { color: '#FFFFFF', fontFamily: 'Saira', fontSize: 9, fontWeight: '900' },
  accordionBody: { overflow: 'hidden', borderTopWidth: StyleSheet.hairlineWidth },
  accordionContent: { padding: 13, gap: 12 },
});
