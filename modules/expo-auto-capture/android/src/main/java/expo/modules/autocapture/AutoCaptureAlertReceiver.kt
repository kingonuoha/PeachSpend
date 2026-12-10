package expo.modules.autocapture

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

// Phase 14 M2 + Phase 19 M1: runs inside :autocapture and handles Confirm and
// Remind later actions on the rich detection alert. Never writes SQLite tables
// directly. Records the action durably in the cross-process file-locked IPC
// store (alert_actions.json) and notifies the main process via an explicit
// internal broadcast (ACTION_ALERT_ACTION) so a live JS runtime drains it
// immediately, while a dead main process drains it on next launch.
//
// Stored records carry draftId, action, and timestamp only. Never raw text.
class AutoCaptureAlertReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val draftId = intent.getStringExtra(AutoCaptureDetectionAlert.EXTRA_DRAFT_ID)?.trim()
    if (draftId.isNullOrEmpty()) return
    val action = when (intent.action) {
      AutoCaptureDetectionAlert.ACTION_CONFIRM -> PENDING_CONFIRM
      AutoCaptureDetectionAlert.ACTION_SNOOZE -> PENDING_SNOOZE
      else -> return
    }
    val receivedAt = System.currentTimeMillis()
    try {
      recordPendingAction(context, draftId, action, receivedAt)
    } catch (_: Exception) {
      return
    }
    // Cancel the tapped alert immediately for snappy visual feedback while the
    // durable JS drain applies the confirm or snooze decision.
    AutoCaptureDetectionAlert.cancel(context, draftId)
    AutoCaptureIpc.sendAlertActionBroadcast(context, draftId, action, receivedAt)
  }

  companion object {
    const val PENDING_CONFIRM = "confirm"
    const val PENDING_SNOOZE = "snooze"

    fun recordPendingAction(
      context: Context,
      draftId: String,
      action: String,
      receivedAt: Long = System.currentTimeMillis(),
    ) {
      AutoCaptureFileStore.recordAlertAction(context, draftId, action, receivedAt)
    }

    fun consumePendingAction(context: Context): Map<String, String?>? {
      return AutoCaptureFileStore.consumeNextAlertAction(context)
    }
  }
}
