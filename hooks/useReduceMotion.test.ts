import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getReduceMotionServerSnapshot,
  getReduceMotionSnapshot,
  getReduceMotionSubscriberCount,
  subscribeReduceMotion,
} from './useReduceMotion';

const accessibilityHarness = vi.hoisted(() => {
  let changeHandler: ((enabled: boolean) => void) | null = null;
  const remove = vi.fn(() => {
    changeHandler = null;
  });
  const isReduceMotionEnabled = vi.fn(async () => false);
  const addEventListener = vi.fn((eventName: string, handler: (enabled: boolean) => void) => {
    if (eventName === 'reduceMotionChanged') {
      changeHandler = handler;
    }
    return { remove };
  });
  return {
    isReduceMotionEnabled,
    addEventListener,
    remove,
    emitChange(enabled: boolean) {
      changeHandler?.(enabled);
    },
    reset() {
      changeHandler = null;
      isReduceMotionEnabled.mockReset();
      isReduceMotionEnabled.mockResolvedValue(false);
      addEventListener.mockClear();
      remove.mockClear();
    },
  };
});

vi.mock('react-native', () => ({
  AccessibilityInfo: {
    isReduceMotionEnabled: accessibilityHarness.isReduceMotionEnabled,
    addEventListener: accessibilityHarness.addEventListener,
  },
}));

function flushMicrotasks(): Promise<void> {
  return new Promise(resolve => queueMicrotask(resolve));
}

describe('useReduceMotion shared singleton store (Phase 20 M2)', () => {
  beforeEach(() => {
    accessibilityHarness.reset();
  });

  it('registers one AccessibilityInfo read and one listener across 68 concurrent subscribers and cleans up at 0', async () => {
    const callbacks = Array.from({ length: 68 }, () => vi.fn());
    const unsubscribers = callbacks.map(cb => subscribeReduceMotion(cb));

    expect(getReduceMotionSubscriberCount()).toBe(68);
    expect(accessibilityHarness.isReduceMotionEnabled).toHaveBeenCalledTimes(1);
    expect(accessibilityHarness.addEventListener).toHaveBeenCalledTimes(1);
    expect(accessibilityHarness.addEventListener).toHaveBeenCalledWith(
      'reduceMotionChanged',
      expect.any(Function),
    );

    await flushMicrotasks();
    expect(getReduceMotionSnapshot()).toBe(false);
    expect(getReduceMotionServerSnapshot()).toBe(false);

    accessibilityHarness.emitChange(true);
    expect(getReduceMotionSnapshot()).toBe(true);
    for (const cb of callbacks) {
      expect(cb).toHaveBeenCalledTimes(1);
    }

    // Duplicate value emits no redundant subscriber notifications.
    accessibilityHarness.emitChange(true);
    for (const cb of callbacks) {
      expect(cb).toHaveBeenCalledTimes(1);
    }

    // Removing 67 of 68 subscribers keeps the single native subscription alive.
    for (let i = 0; i < 67; i += 1) {
      unsubscribers[i]();
    }
    expect(getReduceMotionSubscriberCount()).toBe(1);
    expect(accessibilityHarness.remove).toHaveBeenCalledTimes(0);

    // Removing the final subscriber tears down the native subscription cleanly.
    unsubscribers[67]();
    expect(getReduceMotionSubscriberCount()).toBe(0);
    expect(accessibilityHarness.remove).toHaveBeenCalledTimes(1);

    // A later mount re-attaches once and reads the fresh OS preference.
    accessibilityHarness.isReduceMotionEnabled.mockResolvedValueOnce(false);
    const laterListener = vi.fn();
    const unsubLater = subscribeReduceMotion(laterListener);
    expect(accessibilityHarness.isReduceMotionEnabled).toHaveBeenCalledTimes(2);
    expect(accessibilityHarness.addEventListener).toHaveBeenCalledTimes(2);
    await flushMicrotasks();
    expect(getReduceMotionSnapshot()).toBe(false);
    expect(laterListener).toHaveBeenCalledTimes(1);
    unsubLater();
    expect(accessibilityHarness.remove).toHaveBeenCalledTimes(2);
  });
});
