import { Platform } from 'react-native';
import { databaseService } from './DatabaseService';
import {
  buildConfirmationNotificationTitle,
  buildExpenseNotificationBody,
  resolveAmountVisibility,
  type ConfirmationNotificationKind,
} from './notificationContent';
import { logger } from '../utils/logger';
import { canUseNativeRuntime, isExpoGoRuntime } from '../utils/runtimeEnvironment';

let Notifications: typeof import('expo-notifications') | null = null;
if (!isExpoGoRuntime()) {
  // Keep native module lazy, Expo Go cannot load it. The try boundary keeps
  // non runtime imports (node tests) honest: a load failure reads as no
  // module instead of crashing the import.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const loadedNotifications = require('expo-notifications') as typeof import('expo-notifications');
    Notifications = loadedNotifications;
    loadedNotifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: false,
      }),
    });
  } catch {
    Notifications = null;
  }
}

// Phase 16 M1 device ping permission. The rich detection alert posts through
// the native NotificationManager, not through this service, but Android 13
// plus gates every post behind the same POST_NOTIFICATIONS runtime grant that
// expo-notifications requests. The Phase 15 build declared the manifest
// permission yet never asked at runtime on the detection path, so the native
// post was refused (caught inside the Kotlin builder, posted false) while the
// draft plus inbox row persisted. These helpers expose that grant so the
// auto-capture setup screen can read it and request it with honest copy. No
// channel, no schedule, and no listener change here: the detection channel
// stays native HIGH with full screen intent, and the expense channel below
// keeps DEFAULT importance.
export type DeviceAlertPermissionState = 'granted' | 'denied' | 'undetermined' | 'unavailable' | 'unsupported';

export function toDeviceAlertPermissionState(status: unknown): DeviceAlertPermissionState {
  if (status === 'granted' || status === 'denied' || status === 'undetermined') return status;
  return 'unavailable';
}

async function resolveNotificationsModule(): Promise<typeof import('expo-notifications') | null> {
  if (Notifications) return Notifications;
  if (!canUseNativeRuntime('expo-notifications')) return null;
  try {
    const loaded = await import('expo-notifications');
    Notifications = loaded;
    loaded.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: false,
      }),
    });
    return loaded;
  } catch {
    return null;
  }
}

class NotificationService {
  private notificationQueue: {
    merchant: string;
    amount: string;
    transactionId?: string;
    kind: ConfirmationNotificationKind;
  }[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly BATCH_WINDOW = 3000;
  private readonly GROUP_ID = 'expense-group';

  async requestPermissions(): Promise<boolean> {
    if (!canUseNativeRuntime('expo-notifications') || !Notifications) return false;
    try {
      const { status: existingStatus } = await Notifications.getPermissionsAsync();
      let finalStatus = existingStatus;

      if (existingStatus !== 'granted') {
        const { status } = await Notifications.requestPermissionsAsync();
        finalStatus = status;
      }

      if (finalStatus !== 'granted') {
        logger.warn('Notification permission not granted');
        return false;
      }

      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync('expenses', {
          name: 'Expense Alerts',
          importance: Notifications.AndroidImportance.DEFAULT,
          vibrationPattern: [0, 100],
          lightColor: '#FFD2C4',
        });
      }

      return true;
    } catch {
      logger.error('Failed to request notification permissions', 'notification_permission_failed');
      return false;
    }
  }

  // Reads the OS device alert grant without prompting. Unsupported means
  // this runtime cannot post (Expo Go, web, missing module); unavailable
  // means the read itself failed. Neither state invents a grant.
  async getDeviceAlertPermission(): Promise<DeviceAlertPermissionState> {
    const native = await resolveNotificationsModule();
    if (!native) return 'unsupported';
    try {
      const { status } = await native.getPermissionsAsync();
      return toDeviceAlertPermissionState(status);
    } catch {
      return 'unavailable';
    }
  }

  // Asks the OS for the device alert grant on Android 13 plus. Returns true
  // only when the grant is held afterwards. A refusal keeps drafts and inbox
  // rows working; only the popup stays silent.
  async requestDeviceAlertPermission(): Promise<boolean> {
    const native = await resolveNotificationsModule();
    if (!native) return false;
    try {
      const { status } = await native.requestPermissionsAsync();
      return status === 'granted';
    } catch {
      logger.error('Failed to request device alert permission', 'device_alert_permission_failed');
      return false;
    }
  }

  scheduleExpenseNotification(merchant: string, amount: string, transactionId?: string): void {
    if (!canUseNativeRuntime('expo-notifications')) return;
    this.notificationQueue.push({ merchant, amount, transactionId, kind: 'expense' });
    this.scheduleBatch();
  }

  scheduleIncomeNotification(sourceName: string, amount: string, transactionId?: string): void {
    if (!canUseNativeRuntime('expo-notifications')) return;
    this.notificationQueue.push({ merchant: sourceName, amount, transactionId, kind: 'income' });
    this.scheduleBatch();
  }

  private scheduleBatch(): void {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
    }

    this.batchTimer = setTimeout(() => {
      this.flushBatch();
    }, this.BATCH_WINDOW);
  }

  // Central visibility gate for every expense notification surface. Callers
  // pass the formatted amount, but only this boundary decides whether it is
  // allowed into an OS notification or the persisted notifications row. This
  // keeps the prices_visible rule in one place instead of one copy per caller.
  private areAmountsVisible(): Promise<boolean> {
    return resolveAmountVisibility(() => databaseService.getSetting('prices_visible'));
  }

  private async flushBatch(): Promise<void> {
    if (!Notifications) return;
    const batch = [...this.notificationQueue];
    this.notificationQueue = [];
    this.batchTimer = null;

    if (batch.length === 0) return;

    try {
      const amountsVisible = await this.areAmountsVisible();
      const title = buildConfirmationNotificationTitle(batch);
      const body = buildExpenseNotificationBody(batch, amountsVisible);
      const recordType = batch.every(item => item.kind === 'expense') ? 'expense' : 'transaction';

      // Persist to database
      try {
        await databaseService.insertNotification({
          id: `notif_${Date.now()}_${Math.random().toString(36).substring(7)}`,
          title,
          body,
          type: recordType,
          data: JSON.stringify({ count: batch.length, transactionId: batch[0]?.transactionId ?? null }),
        });
      } catch {
        logger.warn('Failed to persist notification', 'notification_persist_failed');
      }

      await Notifications.scheduleNotificationAsync({
        content: {
          title,
          body,
          ...(batch.length > 1 ? { categoryIdentifier: this.GROUP_ID } : {}),
          data: { grouped: batch.length > 1, count: batch.length },
          ...(Platform.OS === 'android' ? { channelId: 'expenses' } : {}),
        },
        trigger: null,
      });
    } catch {
      logger.error('Failed to schedule notification', 'notification_schedule_failed');
    }
  }
}

export const notificationService = new NotificationService();
