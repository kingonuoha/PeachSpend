import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notificationService, toDeviceAlertPermissionState } from './NotificationService';

// The service loads expo-notifications through a raw require at module top,
// which vitest cannot intercept, so that load falls through to the real
// package and lands on the caught null path. The live grant paths below run
// through the dynamic import seam, which this mock does intercept. The
// database is stubbed because the permission methods never touch it.
const notificationsMock = vi.hoisted(() => ({
  getPermissionsAsync: vi.fn(),
  requestPermissionsAsync: vi.fn(),
  scheduleNotificationAsync: vi.fn(),
  setNotificationHandler: vi.fn(),
}));
const databaseMock = vi.hoisted(() => ({
  getSetting: vi.fn(),
  insertNotification: vi.fn(),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
}));
vi.mock('expo-constants', () => ({
  default: { appOwnership: null, executionEnvironment: 'standalone' },
}));
vi.mock('expo-notifications', () => notificationsMock);
vi.mock('./DatabaseService', () => ({
  databaseService: databaseMock,
}));

describe('toDeviceAlertPermissionState', () => {
  it('passes the three OS states through and reads anything else as unavailable', () => {
    expect(toDeviceAlertPermissionState('granted')).toBe('granted');
    expect(toDeviceAlertPermissionState('denied')).toBe('denied');
    expect(toDeviceAlertPermissionState('undetermined')).toBe('undetermined');
    expect(toDeviceAlertPermissionState('provisional')).toBe('unavailable');
    expect(toDeviceAlertPermissionState(undefined)).toBe('unavailable');
  });
});

describe('getDeviceAlertPermission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports the live OS grant without prompting', async () => {
    notificationsMock.getPermissionsAsync.mockResolvedValue({ status: 'granted' });
    expect(await notificationService.getDeviceAlertPermission()).toBe('granted');
    expect(notificationsMock.requestPermissionsAsync).not.toHaveBeenCalled();
  });

  it('reports denied and undetermined honestly', async () => {
    notificationsMock.getPermissionsAsync.mockResolvedValue({ status: 'denied' });
    expect(await notificationService.getDeviceAlertPermission()).toBe('denied');
    notificationsMock.getPermissionsAsync.mockResolvedValue({ status: 'undetermined' });
    expect(await notificationService.getDeviceAlertPermission()).toBe('undetermined');
  });

  it('reports unavailable when the read fails', async () => {
    notificationsMock.getPermissionsAsync.mockRejectedValue(new Error('no runtime'));
    expect(await notificationService.getDeviceAlertPermission()).toBe('unavailable');
  });
});

describe('requestDeviceAlertPermission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns true only when the OS grants', async () => {
    notificationsMock.requestPermissionsAsync.mockResolvedValue({ status: 'granted' });
    expect(await notificationService.requestDeviceAlertPermission()).toBe(true);
  });

  it('returns false on refusal and on failure', async () => {
    notificationsMock.requestPermissionsAsync.mockResolvedValue({ status: 'denied' });
    expect(await notificationService.requestDeviceAlertPermission()).toBe(false);
    notificationsMock.requestPermissionsAsync.mockRejectedValue(new Error('no runtime'));
    expect(await notificationService.requestDeviceAlertPermission()).toBe(false);
  });
});

describe('scheduleIncomeNotification and batching (Phase 20 M3)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    notificationsMock.getPermissionsAsync.mockResolvedValue({ status: 'granted' });
    // Ensure the dynamic notifications module reference is resolved in this test runtime.
    await notificationService.getDeviceAlertPermission();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('posts Income Recorded for an income batch and respects prices_visible gating', async () => {
    databaseMock.getSetting.mockResolvedValue('true');
    databaseMock.insertNotification.mockResolvedValue(undefined);
    notificationsMock.scheduleNotificationAsync.mockResolvedValue('notif-1');

    notificationService.scheduleIncomeNotification('Acme Payroll', 'NGN 500');
    await vi.advanceTimersByTimeAsync(3100);

    expect(notificationsMock.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    expect(notificationsMock.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          title: 'Income Recorded',
          body: 'Acme Payroll - NGN 500',
        }),
      }),
    );

    vi.clearAllMocks();
    databaseMock.getSetting.mockResolvedValue('false');
    notificationService.scheduleIncomeNotification('Acme Payroll', 'NGN 500');
    await vi.advanceTimersByTimeAsync(3100);

    expect(notificationsMock.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          title: 'Income Recorded',
          body: 'Acme Payroll',
        }),
      }),
    );
  });

  it('posts N Transactions Recorded when an expense and income share the batch window', async () => {
    databaseMock.getSetting.mockResolvedValue('true');
    databaseMock.insertNotification.mockResolvedValue(undefined);
    notificationsMock.scheduleNotificationAsync.mockResolvedValue('notif-2');

    notificationService.scheduleExpenseNotification('Corner Market', 'NGN 250');
    notificationService.scheduleIncomeNotification('Acme Payroll', 'NGN 500');
    await vi.advanceTimersByTimeAsync(3100);

    expect(notificationsMock.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    expect(notificationsMock.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          title: '2 Transactions Recorded',
          body: 'Corner Market - NGN 250\nAcme Payroll - NGN 500',
        }),
      }),
    );
  });

  it('routes all 4 income call sites to scheduleIncomeNotification', () => {
    const detectionSheet = readFileSync(resolve(__dirname, '../app/detection/[id].tsx'), 'utf8');
    const confirmHost = readFileSync(resolve(__dirname, '../components/ui/AutoCaptureConfirmHost.tsx'), 'utf8');
    const manualIncome = readFileSync(resolve(__dirname, '../app/income/manual.tsx'), 'utf8');
    const recurringService = readFileSync(resolve(__dirname, './RecurringService.ts'), 'utf8');

    expect(detectionSheet).toContain('notificationService.scheduleIncomeNotification(saved.sourceName');
    expect(confirmHost).toContain('notificationService.scheduleIncomeNotification(saved.sourceName');
    // Phase 21 M4 made the income source optional, so the name is resolved through
    // the shared display-name helper before it reaches the notification. The call
    // still goes to the income path, never the expense one.
    expect(manualIncome).toContain('notificationService.scheduleIncomeNotification(incomeDisplayName(savedCandidate.sourceName)');
    expect(manualIncome).not.toContain('scheduleExpenseNotification');
    expect(recurringService).toContain('if (isIncome)');
    expect(recurringService).toContain('notificationService.scheduleIncomeNotification(t.merchant');
  });
});
