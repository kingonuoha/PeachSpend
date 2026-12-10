import { Easing } from 'react-native-reanimated';

// Phase 21 M1 (Issue 8). One motion vocabulary for the whole app.
//
// Before this module, every surface picked its own duration, curve and spring
// inline: pressables used `Easing.inOut(Easing.ease)` at 150ms, the tab bar used
// three different springs, sheets used bezier curves, and the toast used a flat
// spring. Two screens could feel different for no product reason.
//
// Every preset here is plain data, so the same object is valid for both animation
// engines the app already uses:
//   - Reanimated: `withTiming(value, Motion.timing.easeInOut)`
//   - legacy Animated: `Animated.timing(value, { ...Motion.timing.easeInOut, useNativeDriver: true })`
//     `Animated.spring(value, { ...Motion.spring.snappy, useNativeDriver: true })`
//
// The easing functions come from Reanimated because they are worklet compatible,
// which is what lets a `withTiming` use them on the UI thread. They are also plain
// callables, so the legacy driver accepts them unchanged.
//
// Reduce motion is not encoded here. Every consumer already reads the single
// shared `useReduceMotion()` store and snaps to the end state instead of
// animating, so this module holds physics only and never a second preference read.

export const MOTION_DURATION = {
  // Press in/out and other direct manipulation feedback.
  press: 150,
  // Default transition for a value that changes in place.
  base: 240,
  // Bottom sheets sliding in, then leaving faster than they arrive.
  sheetEnter: 300,
  sheetExit: 200,
  // Screen-entry reveals.
  reveal: 280,
  // Long-form brand moments, such as the splash wordmark.
  splash: 600,
  // The splash accent circle expanding to fill the viewport.
  splashExpand: 1000,
  // Decorative loops, such as a recording pulse or a caret.
  loop: 800,
} as const;

export const MOTION_EASING = {
  // The shared ease-in-out curve. Used wherever a value simply travels from A to
  // B and should feel deliberate at both ends.
  easeInOut: Easing.inOut(Easing.cubic),
  // Decelerating curve for something arriving on screen.
  enter: Easing.bezier(0.32, 0.72, 0, 1),
  // Accelerating curve for something leaving.
  exit: Easing.bezier(0.23, 1, 0.32, 1),
  // Symmetric linear ramp for an indefinite loop.
  linear: Easing.linear,
} as const;

// Spring physics tuned for a smooth, non-bouncy settle. Damping is high relative
// to stiffness on purpose: overshoot on a financial figure reads as an error.
export const MOTION_SPRING = {
  // Direct manipulation: a press scaling a control.
  snappy: { damping: 18, stiffness: 240, mass: 0.8 },
  // A bottom sheet settling into place, or snapping back after a short drag.
  sheet: { damping: 22, stiffness: 210, mass: 0.9 },
  // Slow, weighty movement for a large surface.
  gentle: { damping: 20, stiffness: 140, mass: 1 },
  // Toast entry: quick to arrive, no visible bounce.
  toast: { damping: 20, stiffness: 180, mass: 0.7 },
  // The floating action button's open/close travel.
  fab: { damping: 16, stiffness: 210, mass: 0.8 },
} as const;

export const MOTION_TIMING = {
  easeInOut: { duration: MOTION_DURATION.base, easing: MOTION_EASING.easeInOut },
  press: { duration: MOTION_DURATION.press, easing: MOTION_EASING.easeInOut },
  enter: { duration: MOTION_DURATION.sheetEnter, easing: MOTION_EASING.enter },
  exit: { duration: MOTION_DURATION.sheetExit, easing: MOTION_EASING.exit },
  reveal: { duration: MOTION_DURATION.reveal, easing: MOTION_EASING.easeInOut },
} as const;

// Press scale. One value for every custom touch surface so a card, a chip and an
// icon button cannot disagree about how far they sink.
export const MOTION_PRESS_SCALE = 0.96;

export const Motion = {
  duration: MOTION_DURATION,
  easing: MOTION_EASING,
  spring: MOTION_SPRING,
  timing: MOTION_TIMING,
  pressScale: MOTION_PRESS_SCALE,
} as const;
