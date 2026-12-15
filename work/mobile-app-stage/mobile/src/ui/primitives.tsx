import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View, type TextInputProps, type StyleProp, type ViewStyle } from 'react-native';
import { useThemeTokens } from '@/src/state/app-state';

export function PageTitle({ eyebrow, title, detail }: { eyebrow?: string; title: string; detail?: string }) {
  const theme = useThemeTokens();
  return <View style={styles.titleBlock}>
    {eyebrow ? <Text selectable style={[styles.eyebrow, { color: theme.muted }]}>{eyebrow}</Text> : null}
    <Text selectable style={[styles.pageTitle, { color: theme.ink }]}>{title}</Text>
    {detail ? <Text selectable style={[styles.pageDetail, { color: theme.muted }]}>{detail}</Text> : null}
  </View>;
}

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const theme = useThemeTokens();
  return <View style={[styles.card, { backgroundColor: theme.panel, borderColor: theme.line }, style]}>{children}</View>;
}

export function SectionHeading({ title, detail }: { title: string; detail?: string }) {
  const theme = useThemeTokens();
  return <View style={styles.sectionHeading}><Text selectable style={[styles.sectionTitle, { color: theme.ink }]}>{title}</Text>{detail ? <Text selectable style={[styles.caption, { color: theme.muted }]}>{detail}</Text> : null}</View>;
}

export function PrimaryButton({ title, onPress, disabled = false }: { title: string; onPress: () => void; disabled?: boolean }) {
  const theme = useThemeTokens();
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} onPress={onPress} disabled={disabled} style={({ pressed }) => [styles.button, { backgroundColor: theme.signal, borderColor: theme.signal }, disabled && styles.disabled, pressed && !disabled && styles.pressed]}><Text style={[styles.buttonText, { color: theme.onSignal }]}>{title}</Text><View pointerEvents="none" style={[styles.cut, { borderTopColor: theme.panel }]} /></Pressable>;
}

export function SecondaryButton({ title, onPress, variant = 'secondary' }: { title: string; onPress: () => void; variant?: 'secondary' | 'ink' | 'danger' }) {
  const theme = useThemeTokens(); const backgroundColor = variant === 'ink' ? theme.cmdBg : variant === 'danger' ? theme.danger : theme.panel;
  const color = variant === 'ink' ? theme.cmdFg : variant === 'danger' ? theme.onDanger : theme.ink;
  return <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.button, { backgroundColor, color, borderColor: variant === 'secondary' ? theme.line : backgroundColor }, pressed && styles.pressed]}><Text style={[styles.buttonText, { color }]}>{title}</Text><View pointerEvents="none" style={[styles.cut, { borderTopColor: theme.paper }]} /></Pressable>;
}

export function ChoicePill({ title, selected, onPress }: { title: string; selected: boolean; onPress: () => void }) {
  const theme = useThemeTokens();
  return <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={onPress} style={[styles.choice, { borderColor: theme.line, backgroundColor: theme.panel }, selected && { borderColor: theme.ink, backgroundColor: theme.cmdBg }]}><Text selectable style={[styles.choiceText, { color: theme.muted }, selected && { color: theme.cmdFg }]}>{title}</Text></Pressable>;
}

export function LabeledInput({ label, value, onChangeText, ...props }: TextInputProps & { label: string }) {
  const theme = useThemeTokens();
  return <View style={styles.inputGroup}><Text selectable style={[styles.inputLabel, { color: theme.muted }]}>{label}</Text><TextInput value={value} onChangeText={onChangeText} placeholderTextColor={theme.muted} style={[styles.input, { backgroundColor: theme.paper, borderColor: theme.line, color: theme.ink }]} {...props} /></View>;
}

export function InlineMetric({ label, value, detail }: { label: string; value: string; detail?: string }) {
  const theme = useThemeTokens();
  return <View style={styles.metric}><Text selectable style={[styles.metricLabel, { color: theme.muted }]}>{label}</Text><Text selectable style={[styles.metricValue, { color: theme.ink, fontFamily: 'Saira' }]}>{value}</Text>{detail ? <Text selectable style={[styles.caption, { color: theme.muted }]}>{detail}</Text> : null}</View>;
}

const styles = StyleSheet.create({
  titleBlock: { gap: 7, paddingTop: 12, paddingBottom: 4 }, eyebrow: { fontFamily: 'Saira', fontSize: 12, fontWeight: '700', letterSpacing: 0.8 }, pageTitle: { fontSize: 29, fontWeight: '800', letterSpacing: -0.6 }, pageDetail: { fontSize: 15, lineHeight: 22 },
  card: { borderWidth: 1, borderTopWidth: 2, padding: 16, gap: 14 }, sectionHeading: { gap: 4 }, sectionTitle: { fontSize: 17, fontWeight: '800' }, caption: { fontSize: 13, lineHeight: 19 },
  button: { minHeight: 48, borderWidth: 1, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }, buttonText: { fontSize: 15, fontWeight: '800' }, cut: { position: 'absolute', right: 0, bottom: 0, width: 0, height: 0, borderTopWidth: 8, borderLeftWidth: 8, borderLeftColor: 'transparent' }, disabled: { opacity: 0.48 }, pressed: { opacity: 0.76 },
  choice: { borderWidth: 1, minHeight: 42, paddingHorizontal: 14, justifyContent: 'center' }, choiceText: { fontSize: 14, fontWeight: '700' }, inputGroup: { flex: 1, gap: 8 }, inputLabel: { fontSize: 13, fontWeight: '700' }, input: { borderWidth: 1, minHeight: 50, paddingHorizontal: 14, fontSize: 16 }, metric: { gap: 5, flex: 1 }, metricLabel: { fontSize: 12, fontWeight: '600' }, metricValue: { fontSize: 23, fontWeight: '800', fontVariant: ['tabular-nums'] },
});
