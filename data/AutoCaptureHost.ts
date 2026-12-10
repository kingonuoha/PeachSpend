import { v4 as uuid } from 'uuid';
import type {
  AutoCaptureEvent,
  AutoCaptureEventSource,
  AutoCaptureHost as AutoCaptureHostContract,
  AutoCaptureHostState,
  AutoCapturePermission,
  AutoCaptureCapability,
  AutoCaptureSourceDescriptor,
  CaptureRepository,
} from './contracts';

const INITIAL_STATE: AutoCaptureHostState = {
  enabled: false,
  permission: 'unsupported',
  listenerAvailable: false,
  capability: 'unavailable',
  supportedSources: [],
  overlayActive: false,
  pendingCount: 0,
};
const MAX_PENDING_EVENTS = 50;
// Queue dedup window (FR-SHNEW.4, brief section 4, ESC-13-02). Push plus SMS
// twins for the same transaction collapse into one draft inside this window;
// a twin arriving later stays a separate draft. One line to retune.
export const QUEUE_DEDUP_WINDOW_MS = 15 * 60 * 1000;

function normalizeQueueMerchant(merchant: string): string {
  return merchant.trim().toLowerCase().replace(/\s+/g, ' ');
}

export class RootAutoCaptureHost implements AutoCaptureHostContract {
  private state = INITIAL_STATE;
  private currentEvent: AutoCaptureEvent | null = null;
  private pendingEvents: AutoCaptureEvent[] = [];
  private sourceUnsubscribe: (() => void) | null = null;
  private source: AutoCaptureEventSource | null = null;
  private requestedEnabled = false;
  private activeQueueEvents = true;
  private lifecycle = 0;
  private seenEventIds = new Set<string>();
  private listeners = new Set<(state: AutoCaptureHostState) => void>();

  constructor(private readonly repository: CaptureRepository) {}

  getState(): AutoCaptureHostState { return this.state; }

  setEnabled(enabled: boolean): void {
    this.requestedEnabled = enabled;
    if (!enabled) {
      this.stopSource();
      return;
    }
    this.reconcile();
  }

  setPermission(permission: AutoCapturePermission): void {
    this.updateState({ permission });
    this.reconcile();
  }

  setCapability(capability: AutoCaptureCapability, supportedSources: AutoCaptureSourceDescriptor[] = []): void {
    this.updateState({ capability, supportedSources });
  }

  start(source?: AutoCaptureEventSource, queueEvents = true): () => void {
    const nextSource = source ?? null;
    const willBeLive = this.requestedEnabled && this.state.permission === 'granted' && nextSource !== null;
    if (this.source !== nextSource) {
      if (willBeLive) this.detachSubscription();
      else this.stopSubscription();
    }
    this.source = nextSource;
    this.reconcile(queueEvents);
    return () => this.stop();
  }

  syncLifecycle(enabled: boolean, permission: AutoCapturePermission, source?: AutoCaptureEventSource, queueEvents = true): void {
    const nextSource = source ?? null;
    const sameSource = this.source === nextSource;
    const willBeLive = enabled && permission === 'granted' && nextSource !== null;
    const alreadyLive = Boolean(this.sourceUnsubscribe) && this.requestedEnabled && this.state.enabled && this.state.permission === 'granted';

    if (alreadyLive && willBeLive && sameSource && this.activeQueueEvents === queueEvents) return;

    this.requestedEnabled = enabled;
    if (this.state.permission !== permission) this.updateState({ permission });
    if (!sameSource) {
      // Keep the active native guard running when app resume rebuilds a fresh
      // source wrapper for an unchanged enabled+granted state.
      if (willBeLive) this.detachSubscription();
      else this.stopSubscription();
    }
    this.source = nextSource;
    this.reconcile(queueEvents);
  }

  async presentEvent(event: AutoCaptureEvent): Promise<void> {
    if (!this.state.enabled || this.state.permission !== 'granted') return;
    // Queue dedup (FR-SHNEW.4): same normalized merchant plus same amount
    // within the window of a pending or claimed event collapses into one
    // draft. The dropped twin is recorded as duplicate_skipped so the S-22
    // diagnostic card shows why, and the confirm time duplicate check in
    // CaptureService stays untouched as the second net.
    if (this.isQueueDuplicate(event)) {
      await this.repository.recordEvent({
        source: event.candidate.source,
        status: 'duplicate_skipped',
        merchant: event.candidate.merchant,
        amount: event.candidate.amount,
        category: event.candidate.category,
        payload: JSON.stringify({ origin: event.candidate.origin ?? 'auto_capture' }),
      });
      return;
    }
    if (this.currentEvent) {
      if (this.pendingEvents.length >= MAX_PENDING_EVENTS) this.pendingEvents.shift();
      this.pendingEvents.push(event);
    }
    else this.currentEvent = event;
    this.updateState({ overlayActive: true, pendingCount: this.totalPending() });
  }

  subscribe(listener: (state: AutoCaptureHostState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  stop(): void { this.stopSource(); }

  claimOverlay(): AutoCaptureEvent | null {
    if (!this.currentEvent) this.currentEvent = this.pendingEvents.shift() ?? null;
    if (!this.currentEvent) return null;
    this.updateState({ overlayActive: true, pendingCount: this.totalPending() });
    return this.currentEvent;
  }

  releaseOverlay(): void {
    if (!this.currentEvent) return;
    this.currentEvent = null;
    this.updateState({ overlayActive: false, pendingCount: this.totalPending() });
  }

  private async handleEvent(event: AutoCaptureEvent): Promise<void> {
    if (!this.isLive()) return;
    if (this.seenEventIds.has(event.id)) return;
    this.seenEventIds.add(event.id);
    await this.presentEvent(event);
  }

  private stopSource(): void {
    this.lifecycle += 1;
    this.sourceUnsubscribe?.();
    this.sourceUnsubscribe = null;
    this.currentEvent = null;
    this.pendingEvents = [];
    this.seenEventIds.clear();
    this.requestedEnabled = false;
    this.updateState({ listenerAvailable: false, enabled: false, overlayActive: false, pendingCount: this.totalPending() });
  }

  private reconcile(queueEvents = true): void {
    const live = this.requestedEnabled && this.state.permission === 'granted' && this.source !== null;
    if (this.sourceUnsubscribe && live && this.activeQueueEvents === queueEvents) return;
    if (!live) {
      this.stopSubscription();
      this.clearPending();
      this.updateState({ enabled: false, listenerAvailable: false, overlayActive: false, pendingCount: this.totalPending() });
      return;
    }
    const source = this.source;
    if (!source) return;
    this.detachSubscription();
    source.setLifecycle?.(true, this.state.permission);
    const lifecycle = this.lifecycle;
    this.activeQueueEvents = queueEvents;
    this.sourceUnsubscribe = source.subscribe(event => {
      if (lifecycle !== this.lifecycle || !this.isLive()) return;
      if (queueEvents) void this.handleEvent(event);
      else void this.presentEvent(event);
    });
    this.updateState({ enabled: true, listenerAvailable: true });
  }

  private detachSubscription(): void {
    this.lifecycle += 1;
    this.sourceUnsubscribe?.();
    this.sourceUnsubscribe = null;
  }

  private stopSubscription(): void {
    this.detachSubscription();
    this.source?.setLifecycle?.(false, this.state.permission);
  }

  private isLive(): boolean {
    return this.requestedEnabled && this.state.enabled && this.state.permission === 'granted';
  }

  private clearPending(): void {
    this.currentEvent = null;
    this.pendingEvents = [];
  }

  private isQueueDuplicate(event: AutoCaptureEvent): boolean {
    const merchant = normalizeQueueMerchant(event.candidate.merchant);
    const held = this.currentEvent ? [this.currentEvent, ...this.pendingEvents] : this.pendingEvents;
    return held.some(
      existing =>
        normalizeQueueMerchant(existing.candidate.merchant) === merchant &&
        existing.candidate.amount === event.candidate.amount &&
        Math.abs(event.receivedAt - existing.receivedAt) <= QUEUE_DEDUP_WINDOW_MS,
    );
  }

  private totalPending(): number {
    return (this.currentEvent ? 1 : 0) + this.pendingEvents.length;
  }

  private updateState(update: Partial<AutoCaptureHostState>): void {
    this.state = { ...this.state, ...update };
    for (const listener of this.listeners) listener(this.state);
  }
}

export function createAutoCaptureEvent(candidate: AutoCaptureEvent['candidate'], receivedAt = Date.now()): AutoCaptureEvent {
  return { id: uuid(), receivedAt, candidate };
}
