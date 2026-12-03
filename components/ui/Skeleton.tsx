import React, { useEffect } from 'react';
import {
  Animated,
  Easing,
  View,
  type DimensionValue,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { Radii } from '../../constants/tokens';
import { useReduceMotion } from '../../hooks/useReduceMotion';
import { useThemeStyles } from '../../hooks/useThemeStyles';

const PULSE_DURATION_MS = 850;
const PULSE_MIN_OPACITY = 0.45;
const PULSE_MAX_OPACITY = 1;
const REDUCED_MOTION_OPACITY = 0.78;

// Single module-level opacity driver shared by every mounted Skeleton. Starts
// when the first animated Skeleton mounts (0 -> 1) and stops cleanly when the
// last unmounts (1 -> 0) so large loading surfaces animate on one native loop.
const sharedPulseOpacity = new Animated.Value(PULSE_MAX_OPACITY);
let activeAnimatedSkeletons = 0;
let activePulseLoop: Animated.CompositeAnimation | null = null;

function createPulseLoop(): Animated.CompositeAnimation {
  return Animated.loop(
    Animated.sequence([
      Animated.timing(sharedPulseOpacity, {
        toValue: PULSE_MIN_OPACITY,
        duration: PULSE_DURATION_MS,
        easing: Easing.inOut(Easing.ease),
        useNativeDriver: true,
        isInteraction: false,
      }),
      Animated.timing(sharedPulseOpacity, {
        toValue: PULSE_MAX_OPACITY,
        duration: PULSE_DURATION_MS,
        easing: Easing.inOut(Easing.ease),
        useNativeDriver: true,
        isInteraction: false,
      }),
    ]),
  );
}

export function acquireSkeletonPulse(): void {
  activeAnimatedSkeletons += 1;
  if (activeAnimatedSkeletons === 1) {
    sharedPulseOpacity.setValue(PULSE_MAX_OPACITY);
    activePulseLoop = createPulseLoop();
    activePulseLoop.start();
  }
}

export function releaseSkeletonPulse(): void {
  if (activeAnimatedSkeletons <= 0) return;
  activeAnimatedSkeletons -= 1;
  if (activeAnimatedSkeletons === 0 && activePulseLoop) {
    activePulseLoop.stop();
    activePulseLoop = null;
    sharedPulseOpacity.setValue(PULSE_MAX_OPACITY);
  }
}

export function getActiveSkeletonPulseCount(): number {
  return activeAnimatedSkeletons;
}

export function getSharedSkeletonOpacity(): Animated.Value {
  return sharedPulseOpacity;
}

export interface SkeletonProps {
  width: DimensionValue;
  height: number;
  borderRadius?: number;
  style?: StyleProp<ViewStyle>;
}

// Shared neutral loading placeholder backed by one native-driver opacity pulse.
// Color comes from the active theme surface token, never a raw palette value.
export function Skeleton({ width, height, borderRadius = Radii.sm, style }: SkeletonProps) {
  const ts = useThemeStyles();
  const reduceMotion = useReduceMotion();

  useEffect(() => {
    if (reduceMotion) return;
    acquireSkeletonPulse();
    return () => {
      releaseSkeletonPulse();
    };
  }, [reduceMotion]);

  if (reduceMotion) {
    return (
      <View
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[
          {
            width,
            height,
            borderRadius,
            backgroundColor: ts.bg.elevated,
            opacity: REDUCED_MOTION_OPACITY,
          },
          style,
        ]}
      />
    );
  }

  return (
    <Animated.View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        {
          width,
          height,
          borderRadius,
          backgroundColor: ts.bg.elevated,
          opacity: sharedPulseOpacity,
        },
        style,
      ]}
    />
  );
}
