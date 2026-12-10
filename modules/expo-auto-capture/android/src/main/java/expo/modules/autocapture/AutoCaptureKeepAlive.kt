package expo.modules.autocapture

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters

// Kept solely as a safe upgrade bridge: if a user upgrades from an earlier
// release that still had a periodic WorkManager job queued in WorkManager's
// database, this worker cancels the legacy job immediately so WorkManager
// stops waking the heavyweight main React Native process.
class AutoCaptureKeepAliveWorker(
  appContext: Context,
  params: WorkerParameters,
) : Worker(appContext, params) {
  override fun doWork(): Result {
    AutoCaptureKeepAliveScheduler.cancelLegacyWorkManager(applicationContext)
    return Result.success()
  }
}

// Runs inside android:process=":autocapture". Wakes on lightweight AlarmManager
// ticks without loading React Native, checks live in-process listener binding,
// requests NotificationListenerService rebind if unbound, and reschedules the
// next alarm.
class AutoCaptureKeepAliveReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    AutoCaptureKeepAliveScheduler.reconcileInAutoCaptureProcess(context)
  }
}

object AutoCaptureKeepAliveScheduler {
  private const val UNIQUE_WORK_NAME = "expo_auto_capture_keep_alive"
  private const val ALARM_REQUEST_CODE = 4091
  private const val KEEP_ALIVE_INTERVAL_MS = AlarmManager.INTERVAL_FIFTEEN_MINUTES

  fun cancelLegacyWorkManager(context: Context) {
    val appContext = context.applicationContext
    try {
      WorkManager.getInstance(appContext).cancelUniqueWork(UNIQUE_WORK_NAME)
    } catch (_: Exception) {
      // WorkManager is only initialized in the main process, not :autocapture.
    }
  }

  // Invoked by AutoCaptureKeepAliveReceiver inside :autocapture. Checks the
  // true in-process connected flag (which starts false after a HyperOS SIGKILL
  // even when state.json had stale true) so unbound listeners always rebind.
  fun reconcileInAutoCaptureProcess(context: Context) {
    val appContext = context.applicationContext
    if (!AutoCaptureFileStore.isCaptureEnabled(appContext) || !AutoCaptureModule.isListenerEnabled(appContext)) {
      cancel(appContext)
      return
    }
    if (!AutoCaptureNotificationListenerService.isConnectedInProcess()) {
      AutoCaptureFileStore.setListenerConnected(appContext, false)
      AutoCaptureModule.requestListenerRebind(appContext)
    }
    scheduleNextAlarm(appContext)
  }

  fun schedule(context: Context) {
    val appContext = context.applicationContext
    cancelLegacyWorkManager(appContext)
    if (!AutoCaptureFileStore.isCaptureEnabled(appContext) || !AutoCaptureModule.isListenerEnabled(appContext)) {
      cancelAlarm(appContext)
      return
    }
    scheduleNextAlarm(appContext)
  }

  fun cancel(context: Context) {
    val appContext = context.applicationContext
    cancelLegacyWorkManager(appContext)
    cancelAlarm(appContext)
  }

  private fun scheduleNextAlarm(context: Context) {
    try {
      val alarm = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
      val pending = alarmIntent(context)
      val triggerAt = SystemClock.elapsedRealtime() + KEEP_ALIVE_INTERVAL_MS
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        alarm.setAndAllowWhileIdle(
          AlarmManager.ELAPSED_REALTIME_WAKEUP,
          triggerAt,
          pending,
        )
      } else {
        alarm.setInexactRepeating(
          AlarmManager.ELAPSED_REALTIME_WAKEUP,
          triggerAt,
          KEEP_ALIVE_INTERVAL_MS,
          pending,
        )
      }
    } catch (_: Exception) {
      return
    }
  }

  private fun cancelAlarm(context: Context) {
    try {
      val alarm = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
      alarm.cancel(alarmIntent(context))
    } catch (_: Exception) {
      return
    }
  }

  private fun alarmIntent(context: Context): PendingIntent {
    val intent = Intent(context, AutoCaptureKeepAliveReceiver::class.java)
    return PendingIntent.getBroadcast(
      context,
      ALARM_REQUEST_CODE,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }
}
