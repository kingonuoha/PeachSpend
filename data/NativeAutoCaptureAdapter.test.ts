import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { EventSubscription } from 'expo-modules-core';
import {
  createNativeAutoCaptureAdapterFromModule,
  parseGuardStateChangeEvent,
  pendingNativeDetectionToEvent,
  subscribeGuardStateChanged,
  subscribeLiveNativeDetections,
  subscribeNativeDetectionQueued,
  supportsLiveDetectionEvents,
  type GuardStateChangeEvent,
  type NativeAutoCaptureModule,
} from './NativeAutoCaptureAdapter';
import {
  EXCLUDED_AUTO_CAPTURE_PACKAGES,
  EXCLUDED_AUTO_CAPTURE_PACKAGE_PREFIXES,
} from './AutoCaptureSource';
import { isIncomeOverlayCandidate } from '../components/ui/autoCaptureConfirmIncome';
import type { PendingNativeDetection } from './contracts';

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => null,
}));

const NOW = 1_796_257_880_000;

function createMockNativeModule(options: { phase19?: boolean; phase20?: boolean } = {}) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const addListener = vi.fn((eventName: string, listener: (payload: unknown) => void): EventSubscription => {
    const bucket = listeners.get(eventName) ?? new Set();
    bucket.add(listener);
    listeners.set(eventName, bucket);
    return {
      remove: () => {
        bucket.delete(listener);
      },
    };
  });

  const openAutostartSettings = vi.fn(async () => true);
  const getGuardState = vi.fn(async () => ({
    running: true,
    connected: true,
    captureEnabled: true,
    listenerGranted: true,
  }));

  const nativeModule: NativeAutoCaptureModule = {
    getPermissionState: vi.fn(async () => ({ status: 'granted' as const, canRequest: false })),
    getSupportedSources: vi.fn(async () => []),
    openSystemSettings: vi.fn(async () => undefined),
    addListener: addListener as unknown as NativeAutoCaptureModule['addListener'],
    setLifecycle: vi.fn(async () => undefined),
    getBatteryExemption: vi.fn(async () => ({ exempt: true })),
    getGuardState,
    openBatterySettings: vi.fn(async () => undefined),
    showDetectionAlert: vi.fn(async () => ({ posted: true })),
    cancelDetectionAlert: vi.fn(async () => undefined),
    consumePendingAlertAction: vi.fn(async () => null),
    consumePendingNativeDetections: vi.fn(async () => null),
    openAutostartSettings,
    ...(options.phase19 || options.phase20 ? { supportsCrossProcessLiveEvents: () => true } : {}),
    ...(options.phase20 ? { supportsGuardStateEvents: () => true } : {}),
  };

  const emit = (eventName: string, payload: unknown) => {
    for (const listener of listeners.get(eventName) ?? []) {
      listener(payload);
    }
  };

  return { nativeModule, emit, addListener, openAutostartSettings, getGuardState };
}

describe('NativeAutoCaptureAdapter cross-process live bridge', () => {
  it('delivers valid parsed live detections and queued pings on Phase 19 native builds', async () => {
    const { nativeModule, emit, openAutostartSettings, getGuardState } = createMockNativeModule({ phase19: true });
    const adapter = createNativeAutoCaptureAdapterFromModule(nativeModule, 'android');

    expect(adapter.capability).toBe('available');
    expect(supportsLiveDetectionEvents(adapter)).toBe(true);
    await expect(adapter.openAutostartSettings?.()).resolves.toBe(true);
    expect(openAutostartSettings).toHaveBeenCalledTimes(1);
    await expect(adapter.getGuardState?.()).resolves.toEqual({
      running: true,
      connected: true,
      captureEnabled: true,
      listenerGranted: true,
    });
    expect(getGuardState).toHaveBeenCalledTimes(1);

    const received: PendingNativeDetection[] = [];
    const queuedCalls = vi.fn();
    const unsubLive = subscribeLiveNativeDetections(adapter, detection => received.push(detection));
    const unsubQueued = subscribeNativeDetectionQueued(adapter, queuedCalls);

    emit('onLiveDetection', {
      draftId: 'native-live-1',
      sourceId: 'opay',
      packageName: 'team.opay.pay',
      appName: 'OPay',
      receivedAt: NOW,
      amount: 5000,
      currency: 'NGN',
      kind: 'income',
      merchant: 'ADAEZE OKAFOR',
      sourceName: 'ADAEZE OKAFOR',
      directionAmbiguous: false,
      note: 'Detected from OPay',
    });
    // Malformed payload is ignored silently without crashing.
    emit('onLiveDetection', { draftId: '', amount: -10, kind: 'unknown' });
    emit('onDetectionQueued', { draftId: 'native-bg-1' });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      draftId: 'native-live-1',
      kind: 'income',
      sourceName: 'ADAEZE OKAFOR',
      amount: 5000,
      currency: 'NGN',
    });
    expect(queuedCalls).toHaveBeenCalledTimes(1);

    unsubLive();
    unsubQueued();
    emit('onLiveDetection', {
      draftId: 'native-live-2',
      packageName: 'team.opay.pay',
      receivedAt: NOW + 1000,
      amount: 1200,
      currency: 'NGN',
      kind: 'expense',
      merchant: 'CITY MART',
    });
    emit('onDetectionQueued', { draftId: 'native-bg-2' });
    expect(received).toHaveLength(1);
    expect(queuedCalls).toHaveBeenCalledTimes(1);
  });

  it('degrades honestly on older native builds, iOS, and unavailable runtimes', async () => {
    const { nativeModule } = createMockNativeModule({ phase19: false });
    const legacyAdapter = createNativeAutoCaptureAdapterFromModule(nativeModule, 'android');
    const iosAdapter = createNativeAutoCaptureAdapterFromModule(null, 'ios');
    const expoGoAdapter = createNativeAutoCaptureAdapterFromModule(null, 'android');

    for (const adapter of [legacyAdapter, iosAdapter, expoGoAdapter]) {
      expect(supportsLiveDetectionEvents(adapter)).toBe(false);
      expect(subscribeLiveNativeDetections(adapter, () => undefined)).toBeTypeOf('function');
      expect(subscribeNativeDetectionQueued(adapter, () => undefined)).toBeTypeOf('function');
    }
    await expect(iosAdapter.openAutostartSettings?.()).resolves.toBe(false);
    await expect(expoGoAdapter.openAutostartSettings?.()).resolves.toBe(false);
  });

  it('converts parsed native expense and income detections to AutoCaptureEvent without losing direction', () => {
    const expenseEvent = pendingNativeDetectionToEvent({
      draftId: 'native-exp-1',
      sourceId: 'com.android.mms',
      packageName: 'com.android.mms',
      appName: 'Messages',
      receivedAt: NOW,
      amount: 15000,
      currency: 'NGN',
      kind: 'expense',
      merchant: 'CITY MART LAGOS',
      sourceName: null,
      confidence: null,
      directionAmbiguous: false,
      note: 'Detected from Messages',
    });
    expect(isIncomeOverlayCandidate(expenseEvent.candidate)).toBe(false);
    expect(expenseEvent).toMatchObject({
      id: 'native-exp-1',
      candidate: { merchant: 'CITY MART LAGOS', amount: 15000, currency: 'NGN', source: 'auto_capture' },
    });

    const incomeEvent = pendingNativeDetectionToEvent({
      draftId: 'native-inc-1',
      sourceId: 'opay',
      packageName: 'team.opay.pay',
      appName: 'OPay',
      receivedAt: NOW + 1000,
      amount: 5000,
      currency: 'NGN',
      kind: 'income',
      merchant: 'ADAEZE OKAFOR',
      sourceName: 'ADAEZE OKAFOR',
      confidence: null,
      directionAmbiguous: false,
      note: 'Detected from OPay',
    });
    expect(isIncomeOverlayCandidate(incomeEvent.candidate)).toBe(true);
    expect(incomeEvent).toMatchObject({
      id: 'native-inc-1',
      candidate: {
        merchant: 'ADAEZE OKAFOR',
        sourceName: 'ADAEZE OKAFOR',
        amount: 5000,
        currency: 'NGN',
        source: 'auto_capture',
      },
    });
  });
});

describe('Phase 19 structural and survival regression pins', () => {
  it('registers RECURRING_TASK_NAME at top-level module scope in app/_layout.tsx with resetCheck()', () => {
    const layout = readFileSync(resolve(__dirname, '../app/_layout.tsx'), 'utf8');
    const defineIndex = layout.indexOf('TaskManager.defineTask(RECURRING_TASK_NAME');
    const rootLayoutIndex = layout.indexOf('export default function RootLayout');
    expect(defineIndex).toBeGreaterThan(-1);
    expect(rootLayoutIndex).toBeGreaterThan(defineIndex);
    const taskBlock = layout.slice(defineIndex, rootLayoutIndex);
    expect(taskBlock).toContain('recurringService.resetCheck()');
    expect(taskBlock).toContain('recurringService.checkDueRecurring()');
    expect(taskBlock).toContain('BackgroundTask.BackgroundTaskResult.Success');
    expect(layout.slice(rootLayoutIndex)).not.toContain('TaskManager.defineTask');
  });

  it('wires 1-tap Open Autostart Settings and honest guard.connected state in S-22', () => {
    const settingsScreen = readFileSync(resolve(__dirname, '../app/auto-capture-settings.tsx'), 'utf8');
    expect(settingsScreen).toContain('adapter.openAutostartSettings?.()');
    expect(settingsScreen).toContain('title="Open Autostart Settings"');
    expect(settingsScreen).toContain('guard?.connected === true');
    expect(settingsScreen).toContain('guard.connected === false');
  });

  it('uses explicit light/dark colors in detection alert XML with zero ?android:attr text colors', () => {
    const resDir = resolve(__dirname, '../modules/expo-auto-capture/android/src/main/res');
    const lightColors = readFileSync(resolve(resDir, 'values/colors.xml'), 'utf8');
    const darkColors = readFileSync(resolve(resDir, 'values-night/colors.xml'), 'utf8');
    const smallXml = readFileSync(resolve(resDir, 'layout/autocapture_detection_small.xml'), 'utf8');
    const expandedXml = readFileSync(resolve(resDir, 'layout/autocapture_detection_expanded.xml'), 'utf8');

    for (const token of ['autocapture_alert_primary', 'autocapture_alert_secondary', 'autocapture_alert_amount']) {
      expect(lightColors).toContain(token);
      expect(darkColors).toContain(token);
    }
    for (const layoutXml of [smallXml, expandedXml]) {
      expect(layoutXml).toContain('@color/autocapture_alert_');
      expect(layoutXml).not.toContain('?android:attr/textColorPrimary');
      expect(layoutXml).not.toContain('?android:attr/textColorSecondary');
    }
  });

  it('keeps Kotlin module free of Log/println calls and preserves survival primitives', () => {
    const ktDir = resolve(__dirname, '../modules/expo-auto-capture/android/src/main/java/expo/modules/autocapture');
    const ktFiles = readdirSync(ktDir).filter(file => file.endsWith('.kt'));
    expect(ktFiles.length).toBeGreaterThanOrEqual(10);
    for (const file of ktFiles) {
      const content = readFileSync(resolve(ktDir, file), 'utf8');
      expect(content).not.toMatch(/\bLog\./);
      expect(content).not.toMatch(/\bprintln\s*\(/);
    }

    const guardKt = readFileSync(resolve(ktDir, 'AutoCaptureGuardService.kt'), 'utf8');
    expect(guardKt).toContain('override fun onTimeout(startId: Int, fgsType: Int)');
    expect(guardKt).toContain('stopSelf()');

    const keepAliveKt = readFileSync(resolve(ktDir, 'AutoCaptureKeepAlive.kt'), 'utf8');
    expect(keepAliveKt).toContain('cancelUniqueWork(UNIQUE_WORK_NAME)');
    expect(keepAliveKt).not.toContain('PeriodicWorkRequestBuilder');

    const fileStoreKt = readFileSync(resolve(ktDir, 'AutoCaptureFileStore.kt'), 'utf8');
    expect(fileStoreKt).toContain('channel.lock()');
    expect(fileStoreKt).toContain('SHA-256');
  });
});

describe('Phase 20 M1/M3 guard state IPC and TS-Kotlin precision parity', () => {
  it('delivers valid onGuardStateChanged events on Phase 20 builds and degrades honestly elsewhere', () => {
    expect(parseGuardStateChangeEvent({ connected: true, running: false })).toEqual({
      connected: true,
      running: false,
    });
    expect(parseGuardStateChangeEvent({ connected: 'yes', running: true })).toBeNull();
    expect(parseGuardStateChangeEvent(null)).toBeNull();

    const { nativeModule, emit } = createMockNativeModule({ phase20: true });
    const adapter = createNativeAutoCaptureAdapterFromModule(nativeModule, 'android');
    const updates: GuardStateChangeEvent[] = [];
    const unsubscribe = subscribeGuardStateChanged(adapter, update => updates.push(update));

    emit('onGuardStateChanged', { connected: true, running: true });
    emit('onGuardStateChanged', { connected: 'bad' });
    emit('onGuardStateChanged', { connected: false, running: false });
    expect(updates).toEqual([
      { connected: true, running: true },
      { connected: false, running: false },
    ]);

    unsubscribe();
    emit('onGuardStateChanged', { connected: true, running: true });
    expect(updates).toHaveLength(2);

    const legacy = createNativeAutoCaptureAdapterFromModule(createMockNativeModule({ phase19: true }).nativeModule, 'android');
    const ios = createNativeAutoCaptureAdapterFromModule(null, 'ios');
    const expoGo = createNativeAutoCaptureAdapterFromModule(null, 'android');
    for (const fallback of [legacy, ios, expoGo]) {
      const fn = subscribeGuardStateChanged(fallback, () => undefined);
      expect(fn).toBeTypeOf('function');
      expect(() => fn()).not.toThrow();
    }
  });

  it('keeps Kotlin excluded packages and prefixes 100% identical to AutoCaptureSource.ts', () => {
    const ktDir = resolve(__dirname, '../modules/expo-auto-capture/android/src/main/java/expo/modules/autocapture');
    const moduleKt = readFileSync(resolve(ktDir, 'AutoCaptureModule.kt'), 'utf8');

    const pkgBlockMatch = moduleKt.match(/private val excludedPackages = setOf\(([\s\S]*?)\)/);
    expect(pkgBlockMatch).not.toBeNull();
    const ktPackages = Array.from(pkgBlockMatch![1].matchAll(/"([^"]+)"/g), m => m[1]);
    expect(new Set(ktPackages)).toEqual(EXCLUDED_AUTO_CAPTURE_PACKAGES);
    expect(ktPackages).toHaveLength(EXCLUDED_AUTO_CAPTURE_PACKAGES.size);

    const prefixBlockMatch = moduleKt.match(/private val excludedPackagePrefixes = listOf\(([\s\S]*?)\)/);
    expect(prefixBlockMatch).not.toBeNull();
    const ktPrefixes = Array.from(prefixBlockMatch![1].matchAll(/"([^"]+)"/g), m => m[1]);
    expect(ktPrefixes).toEqual([...EXCLUDED_AUTO_CAPTURE_PACKAGE_PREFIXES]);

    expect(moduleKt).toContain('"com.android.mms"');
    expect(moduleKt).toContain('"com.google.android.apps.messaging"');
    expect(moduleKt).toContain('"com.samsung.android.messaging"');
  });

  it('pins Kotlin case-sensitive bare-N, CATEGORY_MESSAGE, 15-min dedup, try/finally rebind, and S-22 live refresh', () => {
    const ktDir = resolve(__dirname, '../modules/expo-auto-capture/android/src/main/java/expo/modules/autocapture');
    const moduleKt = readFileSync(resolve(ktDir, 'AutoCaptureModule.kt'), 'utf8');
    const parserKt = readFileSync(resolve(ktDir, 'AutoCaptureNativeParser.kt'), 'utf8');
    const listenerKt = readFileSync(resolve(ktDir, 'AutoCaptureNotificationListenerService.kt'), 'utf8');
    const fileStoreKt = readFileSync(resolve(ktDir, 'AutoCaptureFileStore.kt'), 'utf8');
    const ipcKt = readFileSync(resolve(ktDir, 'AutoCaptureIpc.kt'), 'utf8');
    const guardKt = readFileSync(resolve(ktDir, 'AutoCaptureGuardService.kt'), 'utf8');
    const settingsScreen = readFileSync(resolve(__dirname, '../app/auto-capture-settings.tsx'), 'utf8');

    // Bare-N case sensitivity and non-currency unit guards in Kotlin parser
    expect(parserKt).toContain('private const val BARE_N_PREFIX = """(?<![A-Za-z])N(?=\\s*\\d)"""');
    expect(parserKt).toContain('NON_CURRENCY_UNIT_AFTER_PATTERN');
    expect(parserKt).toContain('NON_BANK_SMS_SENDER_PATTERN');
    expect(parserKt).toContain('DATA_USAGE_ALERT_PATTERN');
    expect(parserKt).toContain('STRUCTURED_BANK_ALERT_PATTERN');
    expect(parserKt).toContain('opt[\\s-]+out');
    expect(parserKt).toContain('if (!isRegistry && !hasStructuredBankAlertShape(combinedWithoutFooters)) return null');
    expect(parserKt).not.toMatch(/BARE_N_AMOUNT_PATTERN[\s\S]{0,120}IGNORE_CASE/);

    // CATEGORY_MESSAGE, excluded-package short-circuit, and clean AMOUNT_LIKE_PATTERN
    expect(listenerKt).toContain('AutoCaptureModule.isExcludedPackage(packageName)');
    expect(listenerKt).toContain('Notification.CATEGORY_MESSAGE');
    expect(listenerKt).toContain('AutoCaptureModule.isSmsPackage(packageName)');
    expect(listenerKt).toContain('AutoCaptureFileStore.buildCrossChannelFingerprint');
    expect(listenerKt).toContain('AutoCaptureFileStore.markFingerprintIfNew');
    const amountLikeMatch = listenerKt.match(/AMOUNT_LIKE_PATTERN = Regex\(([\s\S]*?)\)/);
    expect(amountLikeMatch).not.toBeNull();
    expect(amountLikeMatch![1]).not.toContain('N(?=');

    // 15-minute SHA-256 fingerprint buffer & 60s rebind cooldown state
    expect(fileStoreKt).toContain('val lastForceRebindAtMs: Long = 0L');
    expect(fileStoreKt).toContain('MAX_FINGERPRINTS = 100');
    expect(fileStoreKt).toContain('CROSS_CHANNEL_DEDUP_WINDOW_MS = 15L * 60L * 1000L');
    expect(fileStoreKt).toContain('fun tryClaimForceRebind');
    expect(fileStoreKt).toContain('fun markFingerprintIfNew');

    // Throttled PackageManager component toggle in try/finally + requestRebind + onGuardStateChanged
    expect(moduleKt).toContain('FORCE_REBIND_COOLDOWN_MS = 60_000L');
    expect(moduleKt).toContain('PackageManager.COMPONENT_ENABLED_STATE_DISABLED');
    expect(moduleKt).toContain('PackageManager.COMPONENT_ENABLED_STATE_ENABLED');
    expect(moduleKt).toContain('PackageManager.DONT_KILL_APP');
    expect(moduleKt).toContain('} finally {');
    expect(moduleKt).toContain('NotificationListenerService.requestRebind(component)');
    expect(moduleKt).toContain('"onGuardStateChanged"');
    expect(ipcKt).toContain('ACTION_GUARD_STATE_CHANGED');
    expect(guardKt).toContain('sendGuardStateChangedBroadcast');
    expect(listenerKt).toContain('sendGuardStateChangedBroadcast');

    // S-22 live refresh + single 1500ms follow-up
    expect(settingsScreen).toContain('subscribeGuardStateChanged');
    expect(settingsScreen).toContain('REBIND_FOLLOW_UP_DELAY_MS = 1500');
  });
});
