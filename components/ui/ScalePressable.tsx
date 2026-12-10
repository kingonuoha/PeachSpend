import React, { useState } from 'react';
import {
  Animated,
  Pressable,
  PressableProps,
  StyleProp,
  ViewStyle,
} from 'react-native';
import * as Haptics from 'expo-haptics';

import { Motion } from '../../constants/motion';
import { useReduceMotion } from '../../hooks/useReduceMotion';

// Shared press primitive for custom (non-PeachButton) touch surfaces. The S-02
// canonical pair applies a `tap-bounce` scale over one press duration to every
// interactive surface, so cards, chips and icon controls use the same motion
// instead of forking a pressed treatment per screen.
//
// Phase 21 M1: the scale and the timing come from `constants/motion.ts`, and
// reduce motion comes from the single shared store in `hooks/useReduceMotion.ts`
// rather than a per-instance AccessibilityInfo listener.

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export interface ScalePressableProps extends Omit<PressableProps, 'style'> {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  // Light haptic on press, matching the app-wide button convention. Disable for
  // surfaces where the OS already gives feedback.
  haptic?: boolean;
}

export const ScalePressable: React.FC<ScalePressableProps> = ({
  children,
  style,
  haptic = true,
  onPress,
  onPressIn,
  onPressOut,
  disabled,
  ...props
}) => {
  const reduceMotion = useReduceMotion();
  const scale = useState(() => new Animated.Value(1))[0];

  const animate = (toValue: number) => {
    if (reduceMotion) {
      scale.setValue(toValue);
      return;
    }
    Animated.timing(scale, {
      ...Motion.timing.press,
      toValue,
      useNativeDriver: true,
    }).start();
  };

  return (
    <AnimatedPressable
      {...props}
      disabled={disabled}
      onPressIn={(event) => {
        animate(Motion.pressScale);
        onPressIn?.(event);
      }}
      onPressOut={(event) => {
        animate(1);
        onPressOut?.(event);
      }}
      onPress={(event) => {
        if (haptic) {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        }
        onPress?.(event);
      }}
      style={[style, { transform: [{ scale }] }]}
    >
      {children}
    </AnimatedPressable>
  );
};
