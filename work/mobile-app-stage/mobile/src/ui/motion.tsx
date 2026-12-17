import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Animated, Easing, Platform, useAnimatedValue, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import * as Haptics from 'expo-haptics';

export function useReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled().then(value => {
      if (active) setReduced(value);
    }).catch(() => undefined);
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduced);
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);
  return reduced;
}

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
  const progress = useAnimatedValue(0);
  const offset = entranceOffset[variant];
  const disabled = reducedMotion || motion === 'off';
  const duration = motion === 'calm' ? 140 : 420;

  useEffect(() => {
    progress.setValue(disabled ? 1 : 0);
    if (disabled) return;
    const animation = Animated.timing(progress, {
      toValue: 1, duration, easing: Easing.out(Easing.cubic), useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [disabled, duration, progress, replayKey, variant]);

  const translate = (start: number) => progress.interpolate({ inputRange: [0, 1], outputRange: [start, 0] });
  const animatedStyle = {
    opacity: variant === 'setup' ? progress : 1,
    transform: [{ translateX: translate(offset.x) }, { translateY: translate(offset.y) }],
  };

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
  const opacity = useAnimatedValue(0);
  const previousKey = useRef(pulseKey);

  useEffect(() => {
    const changed = previousKey.current !== pulseKey;
    previousKey.current = pulseKey;
    opacity.setValue(0);
    if (!changed || reducedMotion || motion === 'off') return;
    const fade = (toValue: number, duration: number) => Animated.timing(opacity, {
      toValue, duration, easing: Easing.linear, useNativeDriver: true,
    });
    const animation = Animated.sequence([fade(1, 12), Animated.delay(118), fade(0, 50)]);
    animation.start();
    return () => animation.stop();
  }, [motion, opacity, pulseKey, reducedMotion]);

  return <Animated.View pointerEvents="none" accessibilityElementsHidden style={[styles.calibration, { opacity }]}>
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
