import { Platform } from 'react-native';
import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';
import type {
  AutoCaptureEvent,
  AutoCapturePermissionState,
  AutoCapturePermission,
  AutoCaptureSourceDescriptor,
  BatteryExemptionState,
  CaptureCandidate,
  DetectionAlertContent,
  DetectionAlertPostResult,
  GuardServiceState,
  NativeAutoCaptureNotification,
  NativeAutoCaptureSourceAdapter,
  PendingAlertAction,
  PendingNativeDetection,
} from './contracts';
import {
  AUTO_CAPTURE_INCOME_CATEGORY,
  createOptionalAutoCaptureSourceAdapter,
  sanitizeNativeNotification,
} from './AutoCaptureSource';

export interface NativeAutoCaptureModule {
  getPermissionState(): Promise<AutoCapturePermissionState>;
  getSupportedSources(): Promise<AutoCaptureSourceDescriptor[]>;
  openSystemSettings(): Promise<void>;
  addListener(eventName: 'onNotification', listener: (notification: NativeAutoCaptureNotification) => void): EventSubscription;
  setLifecycle(enabled: boolean, permission: AutoCapturePermission): Promise<void>;
  // Phase 14 M1 additions. Optional so a dev build compiled before M1 keeps
  // running the JS with an honest fallback instead of crashing on a missing
  // async function.
  getBatteryExemption?(): Promise<BatteryExemptionState>;
  getGuardState?(): Promise<GuardServiceState>;
  openBatterySettings?(): Promise<void>;
  // Phase 14 M2 additions. Same optional rule: older native builds report not
  // posted and drain nothing, so the inbox remains the source of truth.
  showDetectionAlert?(draftId: string, merchant: string, amountText: string, sourceLabel: string, timeText: string): Promise<DetectionAlertPostResult>;
  cancelDetectionAlert?(draftId: string): Promise<void>;
  addListener(eventName: 'onAlertAction', listener: (action: { draftId?: string; action?: string; receivedAt?: string }) => void): EventSubscription;
  consumePendingAlertAction?(): Promise<{ draftId?: string; action?: string; receivedAt?: string } | null>;
  // Phase 17 additions. Same optional rule: older native builds return null / false.
  consumePendingNativeDetections?(): Promise<Record<string, unknown> | null>;
  openAutostartSettings?(): Promise<boolean>;
  // Phase 19 M1/M3 cross-process live & queued event bridge. Optional so older
  // native builds keep falling back cleanly to onNotification.
  supportsCrossProcessLiveEvents?(): boolean;
  addListener(eventName: 'onLiveDetection', listener: (detection: Record<string, unknown>) => void): EventSubscription;
  addListener(eventName: 'onDetectionQueued', listener: (payload: { draftId?: string }) => void): EventSubscription;
  // Phase 20 M1 live guard/listener state event bridge. Optional so older
  // native builds degrade honestly without subscribing to an undeclared event.
  supportsGuardStateEvents?(): boolean;
  addListener(eventName: 'onGuardStateChanged', listener: (payload: { connected?: unknown; running?: unknown }) => void): EventSubscription;
}

export interface GuardStateChangeEvent {
  connected: boolean;
  running: boolean;
}

export interface CrossProcessLiveAdapter extends NativeAutoCaptureSourceAdapter {
  supportsCrossProcessLiveEvents(): boolean;
  subscribeLiveDetections(listener: (detection: PendingNativeDetection) => void): () => void;
  subscribeDetectionQueued(listener: () => void): () => void;
  subscribeGuardStateChanged?(listener: (event: GuardStateChangeEvent) => void): () => void;
}

function getNativeModule(): NativeAutoCaptureModule | null {
  if (Platform.OS !== 'android') return null;
  return requireOptionalNativeModule<NativeAutoCaptureModule>('ExpoAutoCapture');
}

class OptionalNativeAutoCaptureAdapter implements CrossProcessLiveAdapter {
  readonly platform = 'android' as const;
  readonly capability = 'available' as const;

  constructor(private readonly nativeModule: NativeAutoCaptureModule) {}
  getPermissionState(): Promise<AutoCapturePermissionState> { return this.nativeModule.getPermissionState(); }
  getSupportedSources(): Promise<AutoCaptureSourceDescriptor[]> { return this.nativeModule.getSupportedSources(); }
  openSystemSettings(): Promise<void> { return this.nativeModule.openSystemSettings(); }

  async getBatteryExemption(): Promise<BatteryExemptionState> {
    // No detection on older native builds: report not exempt so the setup
    // guide offers the settings path instead of a false all clear.
    if (typeof this.nativeModule.getBatteryExemption !== 'function') return { exempt: false };
    return this.nativeModule.getBatteryExemption();
  }

  async getGuardState(): Promise<GuardServiceState> {
    if (typeof this.nativeModule.getGuardState !== 'function') {
      return { running: false, connected: false, captureEnabled: false, listenerGranted: false };
    }
    return this.nativeModule.getGuardState();
  }

  async openBatterySettings(): Promise<void> {
    if (typeof this.nativeModule.openBatterySettings !== 'function') {
      return this.nativeModule.openSystemSettings();
    }
    return this.nativeModule.openBatterySettings();
  }

  // Phase 14 M2 delegates. Older native builds without the alert functions
  // report not posted and drain nothing, so the inbox stays authoritative.
  async showDetectionAlert(input: DetectionAlertContent): Promise<DetectionAlertPostResult> {
    if (typeof this.nativeModule.showDetectionAlert !== 'function') return { posted: false };
    return this.nativeModule.showDetectionAlert(
      input.draftId,
      input.merchant,
      input.amountText,
      input.sourceLabel,
      input.timeText,
    );
  }

  async cancelDetectionAlert(draftId: string): Promise<void> {
    if (typeof this.nativeModule.cancelDetectionAlert !== 'function') return;
    await this.nativeModule.cancelDetectionAlert(draftId);
  }

  subscribeAlertActions(listener: (action: PendingAlertAction) => void): () => void {
    // Gated on the M2 marker so an older native build never subscribes to an
    // event name it did not declare.
    if (typeof this.nativeModule.consumePendingAlertAction !== 'function') return () => undefined;
    try {
      const subscription = this.nativeModule.addListener('onAlertAction', raw => {
        const action = parseAlertAction(raw);
        if (action) listener(action);
      });
      return () => subscription.remove();
    } catch {
      return () => undefined;
    }
  }

  async consumePendingAlertAction(): Promise<PendingAlertAction | null> {
    if (typeof this.nativeModule.consumePendingAlertAction !== 'function') return null;
    return parseAlertAction(await this.nativeModule.consumePendingAlertAction());
  }

  async consumePendingNativeDetections(): Promise<PendingNativeDetection | null> {
    if (typeof this.nativeModule.consumePendingNativeDetections !== 'function') return null;
    return parsePendingNativeDetection(await this.nativeModule.consumePendingNativeDetections());
  }

  async openAutostartSettings(): Promise<boolean> {
    if (typeof this.nativeModule.openAutostartSettings !== 'function') return false;
    return Boolean(await this.nativeModule.openAutostartSettings());
  }

  supportsCrossProcessLiveEvents(): boolean {
    if (typeof this.nativeModule.supportsCrossProcessLiveEvents !== 'function') return false;
    try {
      return Boolean(this.nativeModule.supportsCrossProcessLiveEvents());
    } catch {
      return false;
    }
  }

  subscribeLiveDetections(listener: (detection: PendingNativeDetection) => void): () => void {
    if (!this.supportsCrossProcessLiveEvents()) return () => undefined;
    try {
      const subscription = this.nativeModule.addListener('onLiveDetection', raw => {
        const parsed = parsePendingNativeDetection(raw);
        if (parsed) listener(parsed);
      });
      return () => subscription.remove();
    } catch {
      return () => undefined;
    }
  }

  subscribeDetectionQueued(listener: () => void): () => void {
    if (!this.supportsCrossProcessLiveEvents()) return () => undefined;
    try {
      const subscription = this.nativeModule.addListener('onDetectionQueued', () => {
        listener();
      });
      return () => subscription.remove();
    } catch {
      return () => undefined;
    }
  }

  supportsGuardStateEvents(): boolean {
    if (typeof this.nativeModule.supportsGuardStateEvents !== 'function') return false;
    try {
      return Boolean(this.nativeModule.supportsGuardStateEvents());
    } catch {
      return false;
    }
  }

  subscribeGuardStateChanged(listener: (event: GuardStateChangeEvent) => void): () => void {
    if (!this.supportsGuardStateEvents()) return () => undefined;
    try {
      const subscription = this.nativeModule.addListener('onGuardStateChanged', raw => {
        const parsed = parseGuardStateChangeEvent(raw);
        if (parsed) listener(parsed);
      });
      return () => subscription.remove();
    } catch {
      return () => undefined;
    }
  }

  subscribe(listener: (notification: NativeAutoCaptureNotification) => void): () => void {
    const subscription = this.nativeModule.addListener('onNotification', notification => {
      const safe = sanitizeNativeNotification(notification);
      if (safe) listener(safe);
    });
    return () => subscription.remove();
  }

  setLifecycle(enabled: boolean, permission: AutoCapturePermission): void {
    void this.nativeModule.setLifecycle(enabled, permission);
  }
}

function isCrossProcessLiveAdapter(
  adapter: NativeAutoCaptureSourceAdapter,
): adapter is CrossProcessLiveAdapter {
  return (
    'supportsCrossProcessLiveEvents' in adapter &&
    typeof adapter.supportsCrossProcessLiveEvents === 'function' &&
    'subscribeLiveDetections' in adapter &&
    typeof adapter.subscribeLiveDetections === 'function' &&
    'subscribeDetectionQueued' in adapter &&
    typeof adapter.subscribeDetectionQueued === 'function'
  );
}

export function createNativeAutoCaptureAdapterFromModule(
  nativeModule: NativeAutoCaptureModule | null,
  platform: 'android' | 'ios' = Platform.OS === 'ios' ? 'ios' : 'android',
): NativeAutoCaptureSourceAdapter {
  if (platform === 'android' && nativeModule) {
    return new OptionalNativeAutoCaptureAdapter(nativeModule);
  }
  return createOptionalAutoCaptureSourceAdapter(platform);
}

export function createNativeAutoCaptureAdapter(): NativeAutoCaptureSourceAdapter {
  return createNativeAutoCaptureAdapterFromModule(
    getNativeModule(),
    Platform.OS === 'ios' ? 'ios' : 'android',
  );
}

export function supportsLiveDetectionEvents(adapter: NativeAutoCaptureSourceAdapter): boolean {
  return (
    adapter.capability === 'available' &&
    isCrossProcessLiveAdapter(adapter) &&
    adapter.supportsCrossProcessLiveEvents()
  );
}

export function subscribeLiveNativeDetections(
  adapter: NativeAutoCaptureSourceAdapter,
  listener: (detection: PendingNativeDetection) => void,
): () => void {
  if (!supportsLiveDetectionEvents(adapter) || !isCrossProcessLiveAdapter(adapter)) {
    return () => undefined;
  }
  return adapter.subscribeLiveDetections(listener);
}

export function subscribeNativeDetectionQueued(
  adapter: NativeAutoCaptureSourceAdapter,
  listener: () => void,
): () => void {
  if (!supportsLiveDetectionEvents(adapter) || !isCrossProcessLiveAdapter(adapter)) {
    return () => undefined;
  }
  return adapter.subscribeDetectionQueued(listener);
}

export function parseGuardStateChangeEvent(
  raw: { connected?: unknown; running?: unknown } | null | undefined,
): GuardStateChangeEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.connected !== 'boolean' || typeof raw.running !== 'boolean') return null;
  return { connected: raw.connected, running: raw.running };
}

export function subscribeGuardStateChanged(
  adapter: NativeAutoCaptureSourceAdapter,
  listener: (event: GuardStateChangeEvent) => void,
): () => void {
  if (
    adapter.capability !== 'available' ||
    !isCrossProcessLiveAdapter(adapter) ||
    typeof adapter.subscribeGuardStateChanged !== 'function'
  ) {
    return () => undefined;
  }
  return adapter.subscribeGuardStateChanged(listener);
}

// Converts a parsed cross-process native detection into the single AutoCaptureEvent
// shape consumed by RootAutoCaptureHost and AutoCaptureConfirmHost (preserving the
// income hybrid sourceName + merchant mirror used by AutoCaptureConfirmHost).
export function pendingNativeDetectionToEvent(detection: PendingNativeDetection): AutoCaptureEvent {
  if (detection.kind === 'income') {
    const sourceName = detection.sourceName?.trim() || detection.merchant;
    const candidate: CaptureCandidate & { sourceName: string } = {
      merchant: sourceName,
      amount: detection.amount,
      currency: detection.currency,
      category: AUTO_CAPTURE_INCOME_CATEGORY,
      date: detection.receivedAt,
      note: detection.note,
      source: 'auto_capture',
      origin: 'auto_capture',
      sourceName,
    };
    return {
      id: detection.draftId,
      receivedAt: detection.receivedAt,
      candidate,
    };
  }

  return {
    id: detection.draftId,
    receivedAt: detection.receivedAt,
    candidate: {
      merchant: detection.merchant,
      amount: detection.amount,
      currency: detection.currency,
      category: 'other',
      date: detection.receivedAt,
      note: detection.note,
      source: 'auto_capture',
      origin: 'auto_capture',
    },
  };
}

// Validates one receiver action record. Anything malformed (missing draft,
// unknown action, non numeric timestamp) reads as null so a corrupt
// record can never confirm or snooze the wrong draft.
export function parseAlertAction(raw: { draftId?: string; action?: string; receivedAt?: string } | null | undefined): PendingAlertAction | null {
  if (!raw) return null;
  const draftId = raw.draftId?.trim();
  if (!draftId) return null;
  if (raw.action !== 'confirm' && raw.action !== 'snooze') return null;
  const receivedAt = Number(raw.receivedAt);
  if (!Number.isFinite(receivedAt) || receivedAt <= 0) return null;
  return { draftId, action: raw.action, receivedAt };
}

export function parsePendingNativeDetection(raw: Record<string, unknown> | null | undefined): PendingNativeDetection | null {
  if (!raw) return null;
  const draftId = typeof raw.draftId === 'string' ? raw.draftId.trim() : '';
  const packageName = typeof raw.packageName === 'string' ? raw.packageName.trim() : '';
  const merchant = typeof raw.merchant === 'string' ? raw.merchant.trim() : '';
  const currency = typeof raw.currency === 'string' ? raw.currency.trim().toUpperCase() : '';
  const kind = raw.kind === 'expense' || raw.kind === 'income' ? raw.kind : null;
  const receivedAt = typeof raw.receivedAt === 'number' ? raw.receivedAt : Number(raw.receivedAt);
  const amount = typeof raw.amount === 'number' ? raw.amount : Number(raw.amount);
  if (
    !draftId ||
    !packageName ||
    !merchant ||
    !currency ||
    !kind ||
    !Number.isFinite(receivedAt) ||
    receivedAt <= 0 ||
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    return null;
  }
  const sourceId = typeof raw.sourceId === 'string' && raw.sourceId.trim() ? raw.sourceId.trim() : packageName;
  const appName = typeof raw.appName === 'string' && raw.appName.trim() ? raw.appName.trim() : 'Payment app';
  const sourceName = typeof raw.sourceName === 'string' && raw.sourceName.trim() ? raw.sourceName.trim() : null;
  const confidenceRaw = typeof raw.confidence === 'number' ? raw.confidence : Number(raw.confidence);
  const confidence = raw.confidence !== null && raw.confidence !== undefined && Number.isFinite(confidenceRaw) && confidenceRaw > 0 && confidenceRaw <= 1
    ? confidenceRaw
    : null;
  const directionAmbiguous = Boolean(raw.directionAmbiguous);
  const note = typeof raw.note === 'string' && raw.note.trim() ? raw.note.trim() : `Detected from ${appName}`;
  return {
    draftId,
    sourceId,
    packageName,
    appName,
    receivedAt,
    amount,
    currency,
    kind,
    merchant,
    sourceName,
    confidence,
    directionAmbiguous,
    note,
  };
}
