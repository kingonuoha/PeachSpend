import { useSyncExternalStore } from 'react';
import { AccessibilityInfo } from 'react-native';

type ReduceMotionListener = () => void;

const listeners = new Set<ReduceMotionListener>();
let reduceMotionValue = false;
let storeActive = false;
let storeGeneration = 0;
let nativeSubscription: { remove: () => void } | null = null;

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function setReduceMotionValue(next: boolean): void {
  if (reduceMotionValue === next) return;
  reduceMotionValue = next;
  notifyListeners();
}

function startStore(): void {
  if (storeActive) return;
  storeActive = true;
  const generation = ++storeGeneration;

  try {
    if (typeof AccessibilityInfo?.isReduceMotionEnabled === 'function') {
      void AccessibilityInfo.isReduceMotionEnabled()
        .then(enabled => {
          if (generation === storeGeneration) {
            setReduceMotionValue(Boolean(enabled));
          }
        })
        .catch(() => undefined);
    }
  } catch {
    // Keep default false when AccessibilityInfo is unavailable.
  }

  try {
    if (typeof AccessibilityInfo?.addEventListener === 'function') {
      nativeSubscription = AccessibilityInfo.addEventListener('reduceMotionChanged', enabled => {
        setReduceMotionValue(Boolean(enabled));
      });
    }
  } catch {
    nativeSubscription = null;
  }
}

function stopStoreIfIdle(): void {
  if (listeners.size > 0) return;
  storeActive = false;
  storeGeneration += 1;
  if (nativeSubscription) {
    try {
      nativeSubscription.remove();
    } catch {
      // Ignore teardown failures on unavailable runtimes.
    }
    nativeSubscription = null;
  }
}

export function subscribeReduceMotion(listener: ReduceMotionListener): () => void {
  listeners.add(listener);
  startStore();
  return () => {
    listeners.delete(listener);
    stopStoreIfIdle();
  };
}

export function getReduceMotionSnapshot(): boolean {
  return reduceMotionValue;
}

export function getReduceMotionServerSnapshot(): boolean {
  return false;
}

export function getReduceMotionSubscriberCount(): number {
  return listeners.size;
}

// Single module-level shared store for the platform reduce-motion preference.
// Ensures mounting many animated components or skeletons simultaneously triggers
// one initial AccessibilityInfo read and one reduceMotionChanged subscription
// app-wide instead of one per component instance.
export function useReduceMotion(): boolean {
  return useSyncExternalStore(
    subscribeReduceMotion,
    getReduceMotionSnapshot,
    getReduceMotionServerSnapshot,
  );
}
