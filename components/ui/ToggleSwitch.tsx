import React, { useEffect } from 'react';
import { StyleSheet } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import * as Haptics from 'expo-haptics';

import { Colors, Radii } from '../../constants/tokens';
import { Motion } from '../../constants/motion';
import { useReduceMotion } from '../../hooks/useReduceMotion';
import { useThemeStyles } from '../../hooks/useThemeStyles';
import { ScalePressable } from './ScalePressable';

// Phase 21 M4. One switch for the expense form, the income form and the recurring
// schedule control. Before this, expense/manual.tsx and income/manual.tsx each
// carried an identical copy, so a tuning change had to be made twice.

const TRACK_WIDTH = 44;
const TRACK_HEIGHT = 24;
const KNOB_SIZE = 20;
const KNOB_TRAVEL = TRACK_WIDTH - KNOB_SIZE - 4;

export interface ToggleSwitchProps {
  value: boolean;
  onToggle: () => void;
  label: string;
  /** Track colour while on. Defaults to the theme primary. */
  activeColor?: string;
}

export function ToggleSwitch({ value, onToggle, label, activeColor }: ToggleSwitchProps) {
  const ts = useThemeStyles();
  const reduceMotion = useReduceMotion();
  const progress = useSharedValue(value ? 1 : 0);

  useEffect(() => {
    progress.value = reduceMotion
      ? (value ? 1 : 0)
      : withTiming(value ? 1 : 0, Motion.timing.easeInOut);
  }, [value, progress, reduceMotion]);

  const knobStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: progress.value * KNOB_TRAVEL }],
  }));

  return (
    <ScalePressable
      haptic={false}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value }}
      onPress={() => { void Haptics.selectionAsync(); onToggle(); }}
      style={[
        styles.track,
        { backgroundColor: value ? (activeColor ?? ts.text.primary) : ts.bg.elevated, borderColor: ts.border.card },
      ]}
    >
      <Animated.View style={[styles.knob, knobStyle]} />
    </ScalePressable>
  );
}

const styles = StyleSheet.create({
  track: {
    width: TRACK_WIDTH,
    height: TRACK_HEIGHT,
    borderRadius: Radii.full,
    borderWidth: 1,
    padding: 2,
    justifyContent: 'center',
    flexShrink: 0,
  },
  knob: {
    width: KNOB_SIZE,
    height: KNOB_SIZE,
    borderRadius: Radii.full,
    backgroundColor: Colors.white,
  },
});
