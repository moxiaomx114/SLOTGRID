import { useEffect, useRef, type ReactNode } from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import * as Haptics from 'expo-haptics';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

export type ScreenMotionVariant = 'trip' | 'slots' | 'plan' | 'setup';
export type ScreenMotionLevel = 'full' | 'calm' | 'off';

type ScreenEntranceProps = {
  children: ReactNode;
  variant: ScreenMotionVariant;
  motion?: ScreenMotionLevel;
  replayKey?: string | number;
  style?: StyleProp<ViewStyle>;
};

const entranceOffset: Record<ScreenMotionVariant, { x: number; y: number }> = {
  trip: { x: 0, y: -7 },
  slots: { x: -12, y: 0 },
  plan: { x: 0, y: 10 },
  setup: { x: 0, y: -4 },
};

export function ScreenEntrance({ children, variant, motion = 'full', replayKey = 0, style }: ScreenEntranceProps) {
  const reducedMotion = useReducedMotion();
  const progress = useSharedValue(0);
  const previousReplayKey = useRef<string | number | null>(null);
  const offset = entranceOffset[variant];
  const disabled = reducedMotion || motion === 'off';
  const duration = motion === 'calm' ? 140 : 420;

  useEffect(() => {
    const entering = previousReplayKey.current !== replayKey;
    previousReplayKey.current = replayKey;
    if (!entering && !disabled) return;
    cancelAnimation(progress);
    if (disabled) {
      progress.value = 1;
      return;
    }
    progress.value = 0;
    progress.value = withTiming(1, {
      duration,
      easing: Easing.out(Easing.cubic),
    });
    return () => cancelAnimation(progress);
  }, [disabled, duration, progress, replayKey, variant]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: variant === 'setup' ? progress.value : 1,
    transform: [
      { translateX: offset.x * (1 - progress.value) },
      { translateY: offset.y * (1 - progress.value) },
    ],
  }));

  return <Animated.View style={[styles.screen, style, animatedStyle]}>{children}</Animated.View>;
}

export function triggerHaptic(kind: 'tap' | 'confirm' | 'warn', enabled: boolean): void {
  if (!enabled || Platform.OS === 'web') return;
  try {
    const feedback = kind === 'tap'
      ? Haptics.selectionAsync()
      : Haptics.notificationAsync(kind === 'confirm'
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Warning);
    void feedback.catch(() => undefined);
  } catch {
    // Haptic hardware is optional.
  }
}

export function TransientCalibrationBar({ pulseKey, motion = 'full' }: { pulseKey: string | number; motion?: ScreenMotionLevel }) {
  const reducedMotion = useReducedMotion();
  const opacity = useSharedValue(0);
  const previousKey = useRef<string | number | null>(null);

  useEffect(() => {
    if (previousKey.current === pulseKey) return;
    const changed = previousKey.current !== null;
    previousKey.current = pulseKey;
    cancelAnimation(opacity);
    if (!changed || reducedMotion || motion === 'off') {
      opacity.value = 0;
      return;
    }
    opacity.value = 0;
    opacity.value = withSequence(
      withTiming(1, { duration: 12, easing: Easing.linear }),
      withTiming(1, { duration: 118, easing: Easing.linear }),
      withTiming(0, { duration: 50, easing: Easing.linear }),
    );
    return () => cancelAnimation(opacity);
  }, [motion, opacity, pulseKey, reducedMotion]);

  const animatedStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return <Animated.View pointerEvents="none" accessibilityElementsHidden style={[styles.calibration, animatedStyle]}>
    <View style={[styles.calibrationSegment, { backgroundColor: '#FF00F0' }]} />
    <View style={[styles.calibrationSegment, { backgroundColor: '#FFFA00' }]} />
    <View style={[styles.calibrationSegment, { backgroundColor: '#00FFA2' }]} />
  </Animated.View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  calibration: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 2,
    flexDirection: 'row',
    zIndex: 100,
  },
  calibrationSegment: { flex: 1, height: 2 },
});
