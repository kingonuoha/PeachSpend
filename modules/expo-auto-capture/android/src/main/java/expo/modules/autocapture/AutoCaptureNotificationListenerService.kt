package expo.modules.autocapture

import android.app.Notification
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Bundle
import android.os.Parcelable
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

// Runs inside android:process=":autocapture". Extracts notification content
// across standard, BigText, InboxStyle (EXTRA_TEXT_LINES), and MessagingStyle
// (EXTRA_MESSAGES) notifications, sweeps unread activeNotifications on connect
// and on explicit internal ACTION_SCAN_ACTIVE requests with SHA-256
// deduplication, parses in memory without storing or logging raw text, and
// routes parsed fields to either the live foreground overlay or durable queue.
class AutoCaptureNotificationListenerService : NotificationListenerService() {
  private var scanActiveReceiver: BroadcastReceiver? = null

  override fun onListenerConnected() {
    super.onListenerConnected()
    connectedInProcess = true
    val state = AutoCaptureFileStore.setListenerConnected(applicationContext, true)
    AutoCaptureIpc.sendGuardStateChangedBroadcast(
      applicationContext,
      connected = state.listenerConnected,
      running = state.guardRunning,
    )
    registerScanActiveReceiver()
    if (AutoCaptureFileStore.isCaptureEnabled(applicationContext) && AutoCaptureModule.isListenerEnabled(applicationContext)) {
      AutoCaptureKeepAliveScheduler.schedule(applicationContext)
      sweepActiveNotifications()
    }
  }

  override fun onListenerDisconnected() {
    connectedInProcess = false
    unregisterScanActiveReceiver()
    val state = AutoCaptureFileStore.setListenerConnected(applicationContext, false)
    AutoCaptureIpc.sendGuardStateChangedBroadcast(
      applicationContext,
      connected = state.listenerConnected,
      running = state.guardRunning,
    )
    if (AutoCaptureFileStore.isCaptureEnabled(applicationContext) && AutoCaptureModule.isListenerEnabled(applicationContext)) {
      AutoCaptureModule.requestListenerRebind(applicationContext)
      AutoCaptureKeepAliveScheduler.schedule(applicationContext)
    }
    super.onListenerDisconnected()
  }

  override fun onDestroy() {
    connectedInProcess = false
    unregisterScanActiveReceiver()
    val state = AutoCaptureFileStore.setListenerConnected(applicationContext, false)
    AutoCaptureIpc.sendGuardStateChangedBroadcast(
      applicationContext,
      connected = state.listenerConnected,
      running = state.guardRunning,
    )
    super.onDestroy()
  }

  override fun onNotificationPosted(sbn: StatusBarNotification) {
    processNotification(sbn)
  }

  private fun registerScanActiveReceiver() {
    if (scanActiveReceiver != null) return
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == AutoCaptureIpc.ACTION_SCAN_ACTIVE) {
          sweepActiveNotifications()
        }
      }
    }
    val filter = IntentFilter(AutoCaptureIpc.ACTION_SCAN_ACTIVE)
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        applicationContext.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
      } else {
        @Suppress("UnspecifiedRegisterReceiverFlag")
        applicationContext.registerReceiver(receiver, filter)
      }
      scanActiveReceiver = receiver
    } catch (_: Exception) {
      scanActiveReceiver = null
    }
  }

  private fun unregisterScanActiveReceiver() {
    val receiver = scanActiveReceiver ?: return
    scanActiveReceiver = null
    try {
      applicationContext.unregisterReceiver(receiver)
    } catch (_: Exception) {
      return
    }
  }

  private fun sweepActiveNotifications() {
    if (!connectedInProcess) return
    if (!AutoCaptureFileStore.isCaptureEnabled(applicationContext)) return
    if (!AutoCaptureModule.isListenerEnabled(applicationContext)) return
    val active = try {
      activeNotifications
    } catch (_: Exception) {
      null
    } ?: return
    active.sortedBy { it.postTime }.forEach { sbn ->
      processNotification(sbn)
    }
  }

  private fun processNotification(sbn: StatusBarNotification) {
    if (!AutoCaptureFileStore.isCaptureEnabled(applicationContext)) return
    if (!AutoCaptureModule.isListenerEnabled(applicationContext)) return
    if (shouldIgnoreNotification(sbn)) return

    val packageName = sbn.packageName ?: return
    val extras = sbn.notification.extras ?: return
    val extracted = extractNotificationContent(extras) ?: return
    val sanitized = AutoCaptureNativeParser.sanitize(extracted.title, extracted.body) ?: return

    val combined = if (sanitized.title != null) "${sanitized.title}\n${sanitized.text}" else sanitized.text
    if (!AutoCaptureModule.isSupportedPackage(packageName) && !hasAmountLikeSignal(combined)) return

    val payload = mutableMapOf<String, Any?>(
      "id" to "${packageName}:${sbn.id}:${sbn.postTime}",
      "packageName" to packageName,
      "appName" to AutoCaptureModule.displayName(packageName),
      "text" to sanitized.text,
      "receivedAt" to sbn.postTime,
    )
    if (sanitized.title != null) payload["title"] = sanitized.title

    val parsed = AutoCaptureNativeParser.parse(payload) ?: return
    val dedupeHash = AutoCaptureFileStore.sha256Hex(
      "$packageName|${sbn.id}|${sbn.postTime}|${sanitized.title.orEmpty()}|${sanitized.text}",
    )
    if (!AutoCaptureFileStore.markSeenIfNew(applicationContext, dedupeHash)) return

    val crossChannelMerchant = parsed.sourceName?.takeIf { it.isNotBlank() } ?: parsed.merchant
    val fingerprintHash = AutoCaptureFileStore.buildCrossChannelFingerprint(
      kind = parsed.kind,
      currency = parsed.currency,
      amount = parsed.amount,
      merchant = crossChannelMerchant,
    )
    if (!AutoCaptureFileStore.markFingerprintIfNew(applicationContext, fingerprintHash, parsed.receivedAt)) return

    AutoCaptureModule.routeParsedDetection(applicationContext, parsed)
  }

  private fun shouldIgnoreNotification(sbn: StatusBarNotification): Boolean {
    val packageName = sbn.packageName?.trim().orEmpty()
    if (packageName.isEmpty() || packageName == applicationContext.packageName) return true
    if (AutoCaptureModule.isExcludedPackage(packageName)) return true
    if (sbn.isOngoing) return true
    val notification = sbn.notification
    val flags = notification.flags
    if ((flags and Notification.FLAG_ONGOING_EVENT) != 0) return true
    if ((flags and Notification.FLAG_GROUP_SUMMARY) != 0) return true
    if (
      notification.category == Notification.CATEGORY_MESSAGE &&
      !AutoCaptureModule.isSmsPackage(packageName) &&
      !AutoCaptureModule.isSupportedPackage(packageName)
    ) {
      return true
    }
    return false
  }

  private data class ExtractedContent(val title: String?, val body: String)

  private fun extractNotificationContent(extras: Bundle): ExtractedContent? {
    val rawTitle = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim()?.takeIf { it.isNotEmpty() }
    val rawText = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim().orEmpty()
    val rawBigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim().orEmpty()
    val textLines = extractTextLines(extras)
    val latestMessage = extractLatestMessagingBundle(extras)

    val resolvedTitle = rawTitle ?: latestMessage?.first
    val body = when {
      latestMessage != null -> latestMessage.second
      else -> selectNonMessagingBody(rawText, rawBigText, textLines)
    }?.takeIf { it.isNotBlank() } ?: return null

    return ExtractedContent(resolvedTitle, body)
  }

  private fun selectNonMessagingBody(rawText: String, rawBigText: String, textLines: String?): String? {
    val combinedStandard = when {
      rawText.isEmpty() -> rawBigText
      rawBigText.isEmpty() -> rawText
      rawBigText.contains(rawText) -> rawBigText
      rawText.contains(rawBigText) -> rawText
      else -> "$rawText\n$rawBigText"
    }
    if (!textLines.isNullOrBlank()) {
      if (combinedStandard.isBlank() || (rawBigText.isEmpty() && textLines.length > combinedStandard.length)) {
        return textLines
      }
    }
    return combinedStandard.takeIf { it.isNotBlank() }
  }

  private fun extractTextLines(extras: Bundle): String? {
    val lines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES) ?: return null
    val nonBlank = lines.mapNotNull { it?.toString()?.trim()?.takeIf { s -> s.isNotEmpty() } }
    if (nonBlank.isEmpty()) return null
    val joined = nonBlank.joinToString("\n")
    if (joined.length <= AutoCaptureNativeParser.MAX_NOTIFICATION_TEXT) return joined
    val kept = ArrayDeque<String>()
    var total = 0
    for (i in nonBlank.indices.reversed()) {
      val line = nonBlank[i]
      val added = if (kept.isEmpty()) line.length else line.length + 1
      if (kept.isNotEmpty() && total + added > AutoCaptureNativeParser.MAX_NOTIFICATION_TEXT) break
      kept.addFirst(line)
      total += added
    }
    return kept.joinToString("\n").takeIf { it.isNotEmpty() }
  }

  private fun extractLatestMessagingBundle(extras: Bundle): Pair<String?, String>? {
    val rawMessages: Array<out Parcelable>? = try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        extras.getParcelableArray(Notification.EXTRA_MESSAGES, Bundle::class.java)
      } else {
        @Suppress("DEPRECATION")
        extras.getParcelableArray(Notification.EXTRA_MESSAGES)
      }
    } catch (_: Exception) {
      null
    }
    if (rawMessages.isNullOrEmpty()) return null
    var latestText: String? = null
    var latestSender: String? = null
    var latestTime = Long.MIN_VALUE
    for (item in rawMessages) {
      val msgBundle = item as? Bundle ?: continue
      val text = msgBundle.getCharSequence("text")?.toString()?.trim().orEmpty()
      if (text.isEmpty()) continue
      val time = msgBundle.getLong("time", Long.MIN_VALUE)
      if (time >= latestTime) {
        latestTime = time
        latestText = text
        latestSender = extractMessageSender(msgBundle)
      }
    }
    return latestText?.let { Pair(latestSender, it) }
  }

  private fun extractMessageSender(msgBundle: Bundle): String? {
    val direct = msgBundle.getCharSequence("sender")?.toString()?.trim()?.takeIf { it.isNotEmpty() }
    if (direct != null) return direct
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      val person = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          msgBundle.getParcelable("sender_person", android.app.Person::class.java)
        } else {
          @Suppress("DEPRECATION")
          msgBundle.getParcelable<android.app.Person>("sender_person")
        }
      } catch (_: Exception) {
        null
      }
      val personName = person?.name?.toString()?.trim()?.takeIf { it.isNotEmpty() }
      if (personName != null) return personName
    }
    return null
  }

  private fun hasAmountLikeSignal(combined: String): Boolean {
    return AutoCaptureNativeParser.hasCurrencyAmount(combined) || AMOUNT_LIKE_PATTERN.containsMatchIn(combined)
  }

  companion object {
    @Volatile
    private var connectedInProcess: Boolean = false

    fun isConnectedInProcess(): Boolean = connectedInProcess

    private val AMOUNT_LIKE_PATTERN = Regex(
      """(?:[$€£₦]|(?<![A-Za-z])(?:USD|EUR|GBP|NGN)(?![A-Za-z]))\s*\d|\b(?:amt|amount)\s*:\s*\d|\d[\d,]*\.\d{1,2}|\d{1,3}(?:,\d{3})+""",
      RegexOption.IGNORE_CASE,
    )
  }
}
