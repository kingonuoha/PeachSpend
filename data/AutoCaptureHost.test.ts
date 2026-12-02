import { describe, expect, it, vi } from 'vitest';
import { QUEUE_DEDUP_WINDOW_MS, RootAutoCaptureHost, createAutoCaptureEvent } from './AutoCaptureHost';
import { resolveExpenseSave } from './CaptureService';
import type { CaptureCandidate, CaptureRepository } from './contracts';

const candidate: CaptureCandidate = {
  merchant: 'Market', amount: 12, currency: 'USD', category: 'groceries', date: 1, source: 'auto_capture',
};

function repository(): CaptureRepository {
  return { enqueueAutoCapture: vi.fn().mockResolvedValue('queue-1'), discardQueuedAutoCaptures: vi.fn().mockResolvedValue(undefined), recordEvent: vi.fn().mockResolvedValue('event') } as unknown as CaptureRepository;
}

describe('RootAutoCaptureHost', () => {
  it('stays inert while disabled or permission is unavailable', async () => {
    const source = { subscribe: vi.fn() };
    const host = new RootAutoCaptureHost(repository());
    host.start(source);
    expect(host.getState()).toMatchObject({ enabled: false, permission: 'unsupported', listenerAvailable: false });
    expect(host.claimOverlay()).toBeNull();
    expect(source.subscribe).not.toHaveBeenCalled();
  });

  it('does not promote cached permission without a listener source', () => {
    const host = new RootAutoCaptureHost(repository());
    host.setPermission('granted');
    host.setEnabled(true);
    expect(host.getState()).toMatchObject({ enabled: false, permission: 'granted' });
  });

  it('keeps detection in memory until confirmation', async () => {
    const listeners: ((event: ReturnType<typeof createAutoCaptureEvent>) => void)[] = [];
    const repo = repository();
    const source = { subscribe: (listener: (event: ReturnType<typeof createAutoCaptureEvent>) => void) => { listeners.push(listener); return () => undefined; } };
    const host = new RootAutoCaptureHost(repo);
    host.start(source);
    host.setPermission('granted');
    host.setEnabled(true);
    expect(host.getState()).toMatchObject({ enabled: true, permission: 'granted', listenerAvailable: true });

    listeners[0](createAutoCaptureEvent(candidate, 10));
    listeners[0](createAutoCaptureEvent({ ...candidate, merchant: 'Cafe' }, 11));
    await Promise.resolve();

    expect(repo.enqueueAutoCapture).not.toHaveBeenCalled();
    expect(host.claimOverlay()?.candidate.merchant).toBe('Market');
    expect(host.claimOverlay()?.candidate.merchant).toBe('Market');
    host.releaseOverlay();
    expect(host.claimOverlay()?.candidate.merchant).toBe('Cafe');
  });

  it('owns subscription lifecycle, deduplicates events, and clears drafts on revoke', async () => {
    const listeners: ((event: ReturnType<typeof createAutoCaptureEvent>) => void)[] = [];
    const repo = repository();
    const source = { subscribe: (listener: (event: ReturnType<typeof createAutoCaptureEvent>) => void) => { listeners.push(listener); return () => undefined; } };
    const host = new RootAutoCaptureHost(repo);
    host.start(source);
    host.setPermission('granted');
    host.setEnabled(true);
    const event = createAutoCaptureEvent(candidate, 10);
    listeners[0](event);
    listeners[0](event);
    host.setPermission('denied');
    listeners[0](event);
    await Promise.resolve();
    expect(repo.enqueueAutoCapture).not.toHaveBeenCalled();
    expect(host.claimOverlay()).toBeNull();
    host.setPermission('granted');
    host.setEnabled(true);
    expect(listeners).toHaveLength(2);
  });

  it('saves confirmed detection once through shared boundary, including save-anyway', async () => {
    const expenses: string[] = [];
    const captureQueue: CaptureCandidate[] = [];
    const repo = {
      ...repository(),
      findDuplicate: vi.fn().mockResolvedValue({ existing: {}, reason: 'merchant_amount_24h' }),
      save: vi.fn(async () => { expenses.push('expense-1'); return { id: 'expense-1' }; }),
      enqueueAutoCapture: vi.fn(async (value: CaptureCandidate) => { captureQueue.push(value); return 'queue-1'; }),
    } as unknown as CaptureRepository;
    const listeners: ((event: ReturnType<typeof createAutoCaptureEvent>) => void)[] = [];
    const source = { subscribe: (listener: (event: ReturnType<typeof createAutoCaptureEvent>) => void) => { listeners.push(listener); return () => undefined; } };
    const host = new RootAutoCaptureHost(repo);
    host.start(source);
    host.setPermission('granted');
    host.setEnabled(true);
    listeners[0](createAutoCaptureEvent(candidate));
    await Promise.resolve();
    const pending = host.claimOverlay();
    expect(expenses).toHaveLength(0);
    expect(captureQueue).toHaveLength(0);
    expect(repo.save).not.toHaveBeenCalled();
    expect(pending).not.toBeNull();
    const duplicate = await resolveExpenseSave(repo, pending!.candidate);
    expect(duplicate.status).toBe('duplicate');
    const saved = await resolveExpenseSave(repo, pending!.candidate, 'save_anyway');
    expect(saved.status).toBe('saved');
    expect(repo.save).toHaveBeenCalledTimes(1);
  });

  it('ships the queue dedup window as one named 15 minute constant', () => {
    expect(QUEUE_DEDUP_WINDOW_MS).toBe(15 * 60 * 1000);
  });

  it('collapses push plus SMS twins inside the window with a duplicate_skipped record', async () => {
    const listeners: ((event: ReturnType<typeof createAutoCaptureEvent>) => void)[] = [];
    const repo = repository();
    const source = { subscribe: (listener: (event: ReturnType<typeof createAutoCaptureEvent>) => void) => { listeners.push(listener); return () => undefined; } };
    const host = new RootAutoCaptureHost(repo);
    host.start(source);
    host.setPermission('granted');
    host.setEnabled(true);
    const firstAt = 1_000_000;
    listeners[0](createAutoCaptureEvent({ ...candidate, merchant: 'Shoprite', amount: 12500 }, firstAt));
    listeners[0](createAutoCaptureEvent({ ...candidate, merchant: '  SHOPRITE ', amount: 12500 }, firstAt + 5 * 60 * 1000));
    await Promise.resolve();
    await Promise.resolve();
    expect(repo.recordEvent).toHaveBeenCalledWith(expect.objectContaining({
      source: 'auto_capture', status: 'duplicate_skipped', merchant: '  SHOPRITE ', amount: 12500,
    }));
    expect(host.claimOverlay()?.candidate).toMatchObject({ merchant: 'Shoprite', amount: 12500 });
    expect(host.getState()).toMatchObject({ pendingCount: 1 });
  });

  it('keeps twins outside the window as separate drafts', async () => {
    const listeners: ((event: ReturnType<typeof createAutoCaptureEvent>) => void)[] = [];
    const repo = repository();
    const source = { subscribe: (listener: (event: ReturnType<typeof createAutoCaptureEvent>) => void) => { listeners.push(listener); return () => undefined; } };
    const host = new RootAutoCaptureHost(repo);
    host.start(source);
    host.setPermission('granted');
    host.setEnabled(true);
    const firstAt = 2_000_000;
    listeners[0](createAutoCaptureEvent({ ...candidate, merchant: 'Shoprite', amount: 12500 }, firstAt));
    listeners[0](createAutoCaptureEvent({ ...candidate, merchant: 'Shoprite', amount: 12500 }, firstAt + 16 * 60 * 1000));
    await Promise.resolve();
    await Promise.resolve();
    expect(repo.recordEvent).not.toHaveBeenCalled();
    expect(host.getState()).toMatchObject({ pendingCount: 2 });
    expect(host.claimOverlay()?.receivedAt).toBe(firstAt);
    host.releaseOverlay();
    expect(host.claimOverlay()?.receivedAt).toBe(firstAt + 16 * 60 * 1000);
  });

  it('keeps the same merchant with a different amount as a separate draft', async () => {
    const listeners: ((event: ReturnType<typeof createAutoCaptureEvent>) => void)[] = [];
    const repo = repository();
    const source = { subscribe: (listener: (event: ReturnType<typeof createAutoCaptureEvent>) => void) => { listeners.push(listener); return () => undefined; } };
    const host = new RootAutoCaptureHost(repo);
    host.start(source);
    host.setPermission('granted');
    host.setEnabled(true);
    listeners[0](createAutoCaptureEvent({ ...candidate, merchant: 'Shoprite', amount: 12500 }, 3_000_000));
    listeners[0](createAutoCaptureEvent({ ...candidate, merchant: 'Shoprite', amount: 13000 }, 3_000_000 + 60 * 1000));
    await Promise.resolve();
    await Promise.resolve();
    expect(repo.recordEvent).not.toHaveBeenCalled();
    expect(host.getState()).toMatchObject({ pendingCount: 2 });
  });

  it('gates source publication on enabled and live permission without stale events', async () => {
    let publish: ((event: ReturnType<typeof createAutoCaptureEvent>) => void) | undefined;
    let allowed = false;
    const source = {
      setLifecycle: (enabled: boolean, permission: 'unsupported' | 'denied' | 'granted') => { allowed = enabled && permission === 'granted'; },
      subscribe: (listener: (event: ReturnType<typeof createAutoCaptureEvent>) => void) => { publish = event => { if (allowed) listener(event); }; return () => { publish = undefined; }; },
    };
    const host = new RootAutoCaptureHost(repository());
    host.syncLifecycle(true, 'granted', source);
    publish?.(createAutoCaptureEvent(candidate));
    await Promise.resolve();
    expect(host.claimOverlay()).not.toBeNull();
    host.syncLifecycle(false, 'granted', source);
    publish?.(createAutoCaptureEvent(candidate));
    expect(host.claimOverlay()).toBeNull();
    host.syncLifecycle(true, 'denied', source);
    expect(allowed).toBe(false);
    host.syncLifecycle(true, 'granted', source);
    expect(allowed).toBe(true);
  });

  it('does not churn setLifecycle(false) before setLifecycle(true) on start or same-source resume', async () => {
    const lifecycleCalls: { enabled: boolean; permission: string }[] = [];
    const subscribe = vi.fn((listener: (event: ReturnType<typeof createAutoCaptureEvent>) => void) => {
      void listener;
      return vi.fn();
    });
    const source = {
      setLifecycle: (enabled: boolean, permission: 'unsupported' | 'denied' | 'granted') => {
        lifecycleCalls.push({ enabled, permission });
      },
      subscribe,
    };
    const host = new RootAutoCaptureHost(repository());
    host.syncLifecycle(true, 'granted', source, false);
    host.syncLifecycle(true, 'granted', source, false);
    host.syncLifecycle(true, 'granted', source, false);

    expect(lifecycleCalls).toEqual([{ enabled: true, permission: 'granted' }]);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(host.getState()).toMatchObject({ enabled: true, permission: 'granted', listenerAvailable: true });
  });

  it('avoids setLifecycle(false) churn when app resume swaps to a fresh wrapper over the same active adapter', async () => {
    const adapterLifecycleCalls: { enabled: boolean; permission: string }[] = [];
    const listeners: ((event: ReturnType<typeof createAutoCaptureEvent>) => void)[] = [];
    const unsubscribes: ReturnType<typeof vi.fn>[] = [];
    const makeWrapper = () => ({
      setLifecycle: (enabled: boolean, permission: 'unsupported' | 'denied' | 'granted') => {
        adapterLifecycleCalls.push({ enabled, permission });
      },
      subscribe: (listener: (event: ReturnType<typeof createAutoCaptureEvent>) => void) => {
        listeners.push(listener);
        const unsubscribe = vi.fn();
        unsubscribes.push(unsubscribe);
        return unsubscribe;
      },
    });

    const host = new RootAutoCaptureHost(repository());
    host.syncLifecycle(true, 'granted', makeWrapper(), false);
    host.syncLifecycle(true, 'granted', makeWrapper(), false);

    expect(adapterLifecycleCalls.every(call => call.enabled === true)).toBe(true);
    expect(adapterLifecycleCalls).toEqual([
      { enabled: true, permission: 'granted' },
      { enabled: true, permission: 'granted' },
    ]);
    expect(unsubscribes[0]).toHaveBeenCalledTimes(1);
    expect(listeners).toHaveLength(2);

    // Events emitted from the stale detached wrapper are ignored; events on
    // the active wrapper are delivered once.
    listeners[0](createAutoCaptureEvent({ ...candidate, merchant: 'Stale' }, 10));
    listeners[1](createAutoCaptureEvent({ ...candidate, merchant: 'Fresh' }, 20));
    await Promise.resolve();
    expect(host.claimOverlay()?.candidate.merchant).toBe('Fresh');
    expect(host.getState().pendingCount).toBe(1);

    // Explicit deactivation still stops the native lifecycle cleanly.
    host.syncLifecycle(false, 'granted', makeWrapper(), false);
    expect(adapterLifecycleCalls.at(-1)).toEqual({ enabled: false, permission: 'granted' });
    expect(host.claimOverlay()).toBeNull();
  });
});
