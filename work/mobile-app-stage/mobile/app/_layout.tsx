import { Component, type ErrorInfo, type ReactNode } from 'react';
import { useFonts } from 'expo-font';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AppStateProvider, useAppState } from '@/src/state/app-state';
import { themes } from '@/src/ui/theme';

type BoundaryState = { error: Error | null };

class AppErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error is rendered in the fallback recovery view to avoid silent crashes.
  }

  render() {
    if (!this.state.error) return this.props.children;
    const theme = themes.day;
    return <ScrollView contentContainerStyle={[styles.fallback, { backgroundColor: theme.paper }]}>
      <View style={[styles.card, { backgroundColor: theme.panel, borderColor: theme.line, borderTopColor: theme.ink }]}>
        <Text style={[styles.kicker, { color: theme.muted }]}>{'// SLOTGRID RECOVERY'}</Text>
        <Text style={[styles.title, { color: theme.ink }]}>页面加载遇到异常</Text>
        <Text selectable style={[styles.message, { color: theme.danger }]}>
          {this.state.error.message || String(this.state.error)}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => this.setState({ error: null })}
          style={[styles.retry, { backgroundColor: theme.signal }]}
        >
          <Text style={[styles.retryText, { color: theme.onSignal }]}>重新加载</Text>
        </Pressable>
      </View>
    </ScrollView>;
  }
}

export function ErrorBoundary({ error, retry }: { error: Error; retry: () => Promise<void> }) {
  const theme = themes.day;
  return <ScrollView contentContainerStyle={[styles.fallback, { backgroundColor: theme.paper }]}>
    <View style={[styles.card, { backgroundColor: theme.panel, borderColor: theme.line, borderTopColor: theme.ink }]}>
      <Text style={[styles.kicker, { color: theme.muted }]}>{'// SLOTGRID RECOVERY'}</Text>
      <Text style={[styles.title, { color: theme.ink }]}>路由页面遇到异常</Text>
      <Text selectable style={[styles.message, { color: theme.danger }]}>{error.message || String(error)}</Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => void retry()}
        style={[styles.retry, { backgroundColor: theme.signal }]}
      >
        <Text style={[styles.retryText, { color: theme.onSignal }]}>重试打开</Text>
      </Pressable>
    </View>
  </ScrollView>;
}

function AppShell() {
  const { themeMode } = useAppState();
  const theme = themes[themeMode];
  // Font loading is intentionally non-blocking. System fonts remain available immediately.
  useFonts({ Saira: require('../assets/fonts/Saira.ttf') });
  return <View style={{ flex: 1, backgroundColor: theme.paper }}>
    <StatusBar style="light" />
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: theme.paper } }}>
      <Stack.Screen name="(tabs)" />
      <Stack.Screen name="pair" />
      <Stack.Screen name="conflicts" />
    </Stack>
  </View>;
}

export default function RootLayout() {
  return <GestureHandlerRootView style={styles.gestureRoot}>
    <SafeAreaProvider><AppErrorBoundary><AppStateProvider><AppShell /></AppStateProvider></AppErrorBoundary></SafeAreaProvider>
  </GestureHandlerRootView>;
}

const styles = StyleSheet.create({
  gestureRoot: { flex: 1 },
  fallback: { flexGrow: 1, justifyContent: 'center', padding: 20 },
  card: { borderWidth: 1, borderTopWidth: 3, padding: 18, gap: 12 },
  kicker: { fontSize: 11, fontWeight: '800', letterSpacing: 1 },
  title: { fontSize: 20, fontWeight: '800' },
  message: { fontSize: 13, lineHeight: 20 },
  retry: { minHeight: 46, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  retryText: { fontSize: 15, fontWeight: '800' },
});
