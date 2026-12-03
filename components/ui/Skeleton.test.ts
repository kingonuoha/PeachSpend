import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireSkeletonPulse,
  getActiveSkeletonPulseCount,
  getSharedSkeletonOpacity,
  releaseSkeletonPulse,
} from './Skeleton';

const animatedHarness = vi.hoisted(() => {
  const start = vi.fn();
  const stop = vi.fn();
  const setValue = vi.fn();
  const timingConfigs: Record<string, unknown>[] = [];

  class MockAnimatedValue {
    constructor(public value: number) {}
    setValue = (next: number) => {
      this.value = next;
      setValue(next);
    };
  }

  const timing = vi.fn((_value: unknown, config: Record<string, unknown>) => {
    timingConfigs.push(config);
    return { start: vi.fn(), stop: vi.fn() };
  });
  const sequence = vi.fn((animations: unknown[]) => ({ animations, start: vi.fn(), stop: vi.fn() }));
  const loop = vi.fn(() => ({ start, stop }));

  return {
    MockAnimatedValue,
    timing,
    sequence,
    loop,
    start,
    stop,
    setValue,
    timingConfigs,
    reset() {
      start.mockClear();
      stop.mockClear();
      setValue.mockClear();
      timing.mockClear();
      sequence.mockClear();
      loop.mockClear();
      timingConfigs.length = 0;
    },
  };
});

vi.mock('react-native', () => ({
  Animated: {
    Value: animatedHarness.MockAnimatedValue,
    View: 'Animated.View',
    loop: animatedHarness.loop,
    sequence: animatedHarness.sequence,
    timing: animatedHarness.timing,
  },
  Easing: {
    ease: (t: number) => t,
    inOut: (fn: (t: number) => number) => fn,
  },
  View: 'View',
}));

vi.mock('../../hooks/useReduceMotion', () => ({
  useReduceMotion: () => false,
}));

vi.mock('../../hooks/useThemeStyles', () => ({
  useThemeStyles: () => ({ bg: { elevated: '#EAE6F8' } }),
}));

describe('Skeleton shared native-driver pulse (Phase 20 M2)', () => {
  beforeEach(() => {
    while (getActiveSkeletonPulseCount() > 0) {
      releaseSkeletonPulse();
    }
    animatedHarness.reset();
  });

  it('starts one shared native-driver Animated.loop for 68 simultaneous skeletons and stops at 0', () => {
    const sharedValue = getSharedSkeletonOpacity();
    expect(sharedValue).toBeDefined();

    for (let i = 0; i < 68; i += 1) {
      acquireSkeletonPulse();
    }

    expect(getActiveSkeletonPulseCount()).toBe(68);
    expect(animatedHarness.loop).toHaveBeenCalledTimes(1);
    expect(animatedHarness.start).toHaveBeenCalledTimes(1);
    expect(animatedHarness.stop).toHaveBeenCalledTimes(0);
    expect(animatedHarness.timingConfigs).toHaveLength(2);
    for (const config of animatedHarness.timingConfigs) {
      expect(config.useNativeDriver).toBe(true);
      expect(config.isInteraction).toBe(false);
    }

    for (let i = 0; i < 67; i += 1) {
      releaseSkeletonPulse();
    }
    expect(getActiveSkeletonPulseCount()).toBe(1);
    expect(animatedHarness.stop).toHaveBeenCalledTimes(0);

    releaseSkeletonPulse();
    expect(getActiveSkeletonPulseCount()).toBe(0);
    expect(animatedHarness.stop).toHaveBeenCalledTimes(1);
    expect(animatedHarness.setValue).toHaveBeenLastCalledWith(1);

    // Extra release is a safe no-op.
    releaseSkeletonPulse();
    expect(getActiveSkeletonPulseCount()).toBe(0);
    expect(animatedHarness.stop).toHaveBeenCalledTimes(1);
  });

  it('removes Reanimated worklets, LinearGradient, and onLayout while preserving token and a11y props', () => {
    const source = readFileSync(resolve(__dirname, './Skeleton.tsx'), 'utf8');
    expect(source).not.toContain('react-native-reanimated');
    expect(source).not.toContain('useSharedValue');
    expect(source).not.toContain('withRepeat');
    expect(source).not.toContain('LinearGradient');
    expect(source).not.toContain('onLayout');
    expect(source).toContain('useNativeDriver: true');
    expect(source).toContain('isInteraction: false');
    expect(source).toContain('ts.bg.elevated');
    expect(source).toContain('accessibilityElementsHidden');
    expect(source).toContain('importantForAccessibility="no-hide-descendants"');
    expect(source).toContain('useReduceMotion');
  });
});
