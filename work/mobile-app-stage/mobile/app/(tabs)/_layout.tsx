import { Tabs } from 'expo-router';
import { useIsFocused } from 'expo-router';
import type { BottomTabBarProps } from 'expo-router/build/react-navigation/bottom-tabs/types';
import type { ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAppState, useThemeTokens } from '@/src/state/app-state';
import { SlotgridIcon, type SlotgridIconName } from '@/src/ui/icons';
import { ScreenEntrance, TransientCalibrationBar, triggerHaptic, type ScreenMotionVariant } from '@/src/ui/motion';
import { SlotgridWebApp } from '@/src/ui/slotgrid-webview';

const screenVariants: Record<string, ScreenMotionVariant> = {
  index: 'trip',
  schedule: 'slots',
  arrange: 'plan',
  profile: 'setup',
};

const tabLabels: Record<string, {
  index: string;
  english: string;
  chinese: string;
  icon: SlotgridIconName;
}> = {
  index: { index: '01', english: 'TRIP', chinese: '行程', icon: 'trip' },
  schedule: { index: '02', english: 'SLOTS', chinese: '课表', icon: 'slots' },
  arrange: { index: '03', english: 'PLAN', chinese: '规划', icon: 'plan' },
  profile: { index: '04', english: 'SETUP', chinese: '我的', icon: 'setup' },
};

function TabScreenEntrance({ routeName, children }: { routeName: string; children: ReactNode }) {
  const { prefsV2 } = useAppState();
  const focused = useIsFocused();
  const wasFocused = useRef(focused);
  const [replayKey, setReplayKey] = useState(0);
  const variant = screenVariants[routeName] ?? 'trip';
  useEffect(() => {
    if (focused && !wasFocused.current) setReplayKey((current) => current + 1);
    wasFocused.current = focused;
  }, [focused]);
  return <ScreenEntrance variant={variant} motion={prefsV2.motion} replayKey={replayKey}>{children}</ScreenEntrance>;
}

function EndfieldTabBar({ state, descriptors, emitter, navigateToTab }: BottomTabBarProps) {
  const insets = useSafeAreaInsets();
  const theme = useThemeTokens();
  const { prefsV2, themeMode } = useAppState();
  return <View style={styles.barFrame}>
    <TransientCalibrationBar pulseKey={themeMode + ':' + state.index} motion={prefsV2.motion} />
    <View style={[styles.bar, { backgroundColor: theme.panel, borderTopColor: theme.borderOuter, paddingBottom: Math.min(insets.bottom, 14) }]}>
      {state.routes.map((route, routeIndex) => {
        const config = tabLabels[route.name];
        if (!config) return null;
        const focused = state.index === routeIndex;
        const color = focused ? theme.tabActiveFg : theme.muted;
        const onPress = () => {
          const event = emitter.emit({ type: 'tabPress', target: route.key, canPreventDefault: true });
          if (!focused && !event.defaultPrevented) {
            triggerHaptic('tap', prefsV2.haptic);
            navigateToTab(route.key);
          }
        };
        const onLongPress = () => emitter.emit({ type: 'tabLongPress', target: route.key });
        return <Pressable
          key={route.key}
          accessibilityRole="tab"
          accessibilityState={{ selected: focused }}
          accessibilityLabel={descriptors[route.key].options.tabBarAccessibilityLabel ?? config.chinese + ' ' + config.english}
          testID={descriptors[route.key].options.tabBarButtonTestID}
          onPress={onPress}
          onLongPress={onLongPress}
          style={[styles.tab, { backgroundColor: focused ? theme.tabActiveBg : theme.panel, borderRightColor: theme.line }]}
        >
          {focused ? <View pointerEvents="none" style={[styles.activeRule, { backgroundColor: theme.signal }]} /> : null}
          <View style={styles.tabTop}>
            <Text style={[styles.index, { color }]}>{config.index}</Text>
            <SlotgridIcon name={config.icon} size={17} color={color} secondaryColor={theme.tabActiveBg} />
          </View>
          <Text style={[styles.english, { color }]}>{config.english}</Text>
          <Text style={[styles.chinese, { color }]}>{config.chinese}</Text>
        </Pressable>;
      })}
    </View>
  </View>;
}

export default function TabLayout() {
  if (Platform.OS !== 'web') {
    return <SlotgridWebApp />;
  }
  return <Tabs
    tabBar={(props) => <EndfieldTabBar {...props} />}
    screenOptions={{ headerShown: false, tabBarStyle: { display: 'none' } }}
    screenLayout={({ route, children }) => <TabScreenEntrance routeName={route.name}>{children}</TabScreenEntrance>}
  >
    <Tabs.Screen name="index" options={{ title: '行程' }} />
    <Tabs.Screen name="schedule" options={{ title: '课表' }} />
    <Tabs.Screen name="arrange" options={{ title: '规划' }} />
    <Tabs.Screen name="profile" options={{ title: '我的' }} />
  </Tabs>;
}

const styles = StyleSheet.create({
  barFrame: { position: 'relative' },
  bar: { minHeight: 64, flexDirection: 'row', borderTopWidth: 1, paddingTop: 2 },
  tab: { flex: 1, minHeight: 60, alignItems: 'center', justifyContent: 'center', paddingTop: 7, gap: 1, borderRightWidth: 1, overflow: 'hidden', position: 'relative' },
  activeRule: { position: 'absolute', top: 0, left: 0, right: 0, height: 3 },
  tabTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, minHeight: 19 },
  index: { fontSize: 10, fontWeight: '800', fontVariant: ['tabular-nums'], minWidth: 17, textAlign: 'center', includeFontPadding: false },
  english: { fontFamily: 'Saira', fontSize: 9, fontWeight: '700', letterSpacing: 1 },
  chinese: { fontSize: 12, fontWeight: '800', lineHeight: 15 },
});
