package expo.modules.autocapture

import android.content.Context
import android.content.Intent

// Phase 19 M1 explicit internal broadcast contract between the isolated
// :autocapture process and the main app process. Every broadcast is restricted
// to context.packageName and carries parsed detection fields or action ids
// only, never raw notification text.
object AutoCaptureIpc {
  const val ACTION_LIVE_DETECTION = "expo.modules.autocapture.internal.ACTION_LIVE_DETECTION"
  const val ACTION_ALERT_ACTION = "expo.modules.autocapture.internal.ACTION_ALERT_ACTION"
  const val ACTION_DETECTION_QUEUED = "expo.modules.autocapture.internal.ACTION_DETECTION_QUEUED"
  const val ACTION_SCAN_ACTIVE = "expo.modules.autocapture.internal.ACTION_SCAN_ACTIVE"
  const val ACTION_GUARD_STATE_CHANGED = "expo.modules.autocapture.internal.ACTION_GUARD_STATE_CHANGED"

  private const val EXTRA_DRAFT_ID = "draftId"
  private const val EXTRA_SOURCE_ID = "sourceId"
  private const val EXTRA_PACKAGE_NAME = "packageName"
  private const val EXTRA_APP_NAME = "appName"
  private const val EXTRA_RECEIVED_AT = "receivedAt"
  private const val EXTRA_AMOUNT = "amount"
  private const val EXTRA_CURRENCY = "currency"
  private const val EXTRA_KIND = "kind"
  private const val EXTRA_MERCHANT = "merchant"
  private const val EXTRA_SOURCE_NAME = "sourceName"
  private const val EXTRA_HAS_CONFIDENCE = "hasConfidence"
  private const val EXTRA_CONFIDENCE = "confidence"
  private const val EXTRA_DIRECTION_AMBIGUOUS = "directionAmbiguous"
  private const val EXTRA_NOTE = "note"
  private const val EXTRA_AMOUNT_TEXT = "amountText"
  private const val EXTRA_TIME_TEXT = "timeText"
  private const val EXTRA_ACTION = "action"
  private const val EXTRA_CONNECTED = "connected"
  private const val EXTRA_RUNNING = "running"

  fun sendLiveDetectionBroadcast(context: Context, parsed: AutoCaptureNativeParser.ParsedDetection) {
    try {
      val intent = Intent(ACTION_LIVE_DETECTION).apply {
        setPackage(context.packageName)
        putExtra(EXTRA_DRAFT_ID, parsed.draftId)
        putExtra(EXTRA_SOURCE_ID, parsed.sourceId)
        putExtra(EXTRA_PACKAGE_NAME, parsed.packageName)
        putExtra(EXTRA_APP_NAME, parsed.appName)
        putExtra(EXTRA_RECEIVED_AT, parsed.receivedAt)
        putExtra(EXTRA_AMOUNT, parsed.amount)
        putExtra(EXTRA_CURRENCY, parsed.currency)
        putExtra(EXTRA_KIND, parsed.kind)
        putExtra(EXTRA_MERCHANT, parsed.merchant)
        if (parsed.sourceName != null) {
          putExtra(EXTRA_SOURCE_NAME, parsed.sourceName)
        }
        if (parsed.confidence != null) {
          putExtra(EXTRA_HAS_CONFIDENCE, true)
          putExtra(EXTRA_CONFIDENCE, parsed.confidence)
        } else {
          putExtra(EXTRA_HAS_CONFIDENCE, false)
        }
        putExtra(EXTRA_DIRECTION_AMBIGUOUS, parsed.directionAmbiguous)
        putExtra(EXTRA_NOTE, parsed.note)
        putExtra(EXTRA_AMOUNT_TEXT, parsed.amountText)
        putExtra(EXTRA_TIME_TEXT, parsed.timeText)
      }
      context.sendBroadcast(intent)
    } catch (_: Exception) {
      return
    }
  }

  fun parseLiveDetectionIntent(intent: Intent): AutoCaptureNativeParser.ParsedDetection? {
    val draftId = intent.getStringExtra(EXTRA_DRAFT_ID)?.trim().orEmpty()
    val packageName = intent.getStringExtra(EXTRA_PACKAGE_NAME)?.trim().orEmpty()
    val merchant = intent.getStringExtra(EXTRA_MERCHANT)?.trim().orEmpty()
    val currency = intent.getStringExtra(EXTRA_CURRENCY)?.trim().orEmpty()
    val kind = intent.getStringExtra(EXTRA_KIND)?.trim().orEmpty()
    val receivedAt = intent.getLongExtra(EXTRA_RECEIVED_AT, 0L)
    val amount = intent.getDoubleExtra(EXTRA_AMOUNT, Double.NaN)
    if (
      draftId.isEmpty() ||
      packageName.isEmpty() ||
      merchant.isEmpty() ||
      currency.isEmpty() ||
      (kind != "expense" && kind != "income") ||
      receivedAt <= 0L ||
      !amount.isFinite() ||
      amount <= 0.0
    ) {
      return null
    }
    val sourceId = intent.getStringExtra(EXTRA_SOURCE_ID)?.trim()?.takeIf { it.isNotEmpty() } ?: packageName
    val appName = intent.getStringExtra(EXTRA_APP_NAME)?.trim()?.takeIf { it.isNotEmpty() } ?: "Payment app"
    val sourceName = intent.getStringExtra(EXTRA_SOURCE_NAME)?.trim()?.takeIf { it.isNotEmpty() }
    val confidence = if (intent.getBooleanExtra(EXTRA_HAS_CONFIDENCE, false)) {
      val raw = intent.getDoubleExtra(EXTRA_CONFIDENCE, Double.NaN)
      raw.takeIf { it.isFinite() && it > 0.0 && it <= 1.0 }
    } else {
      null
    }
    val directionAmbiguous = intent.getBooleanExtra(EXTRA_DIRECTION_AMBIGUOUS, false)
    val note = intent.getStringExtra(EXTRA_NOTE)?.trim().orEmpty()
    val amountText = intent.getStringExtra(EXTRA_AMOUNT_TEXT)?.trim().orEmpty()
    val timeText = intent.getStringExtra(EXTRA_TIME_TEXT)?.trim().orEmpty()
    return AutoCaptureNativeParser.ParsedDetection(
      draftId = draftId,
      sourceId = sourceId,
      packageName = packageName,
      appName = appName,
      receivedAt = receivedAt,
      amount = amount,
      currency = currency,
      kind = kind,
      merchant = merchant,
      sourceName = sourceName,
      confidence = confidence,
      directionAmbiguous = directionAmbiguous,
      note = note,
      amountText = amountText,
      timeText = timeText,
    )
  }

  fun toJsMap(parsed: AutoCaptureNativeParser.ParsedDetection): Map<String, Any?> {
    return mapOf(
      "draftId" to parsed.draftId,
      "sourceId" to parsed.sourceId,
      "packageName" to parsed.packageName,
      "appName" to parsed.appName,
      "receivedAt" to parsed.receivedAt,
      "amount" to parsed.amount,
      "currency" to parsed.currency,
      "kind" to parsed.kind,
      "merchant" to parsed.merchant,
      "sourceName" to parsed.sourceName,
      "confidence" to parsed.confidence,
      "directionAmbiguous" to parsed.directionAmbiguous,
      "note" to parsed.note,
    )
  }

  fun sendDetectionQueuedBroadcast(context: Context, draftId: String) {
    try {
      val intent = Intent(ACTION_DETECTION_QUEUED).apply {
        setPackage(context.packageName)
        putExtra(EXTRA_DRAFT_ID, draftId)
      }
      context.sendBroadcast(intent)
    } catch (_: Exception) {
      return
    }
  }

  fun sendAlertActionBroadcast(context: Context, draftId: String, action: String, receivedAt: Long) {
    try {
      val intent = Intent(ACTION_ALERT_ACTION).apply {
        setPackage(context.packageName)
        putExtra(EXTRA_DRAFT_ID, draftId)
        putExtra(EXTRA_ACTION, action)
        putExtra(EXTRA_RECEIVED_AT, receivedAt.toString())
      }
      context.sendBroadcast(intent)
    } catch (_: Exception) {
      return
    }
  }

  fun parseAlertActionIntent(intent: Intent): Map<String, String>? {
    val draftId = intent.getStringExtra(EXTRA_DRAFT_ID)?.trim().orEmpty()
    val action = intent.getStringExtra(EXTRA_ACTION)?.trim().orEmpty()
    val receivedAt = intent.getStringExtra(EXTRA_RECEIVED_AT)?.trim().orEmpty()
    if (draftId.isEmpty() || action.isEmpty()) return null
    return mapOf(
      "draftId" to draftId,
      "action" to action,
      "receivedAt" to receivedAt.ifEmpty { System.currentTimeMillis().toString() },
    )
  }

  fun sendScanActiveBroadcast(context: Context) {
    try {
      val intent = Intent(ACTION_SCAN_ACTIVE).apply {
        setPackage(context.packageName)
      }
      context.sendBroadcast(intent)
    } catch (_: Exception) {
      return
    }
  }

  fun sendGuardStateChangedBroadcast(context: Context, connected: Boolean, running: Boolean) {
    try {
      val intent = Intent(ACTION_GUARD_STATE_CHANGED).apply {
        setPackage(context.packageName)
        putExtra(EXTRA_CONNECTED, connected)
        putExtra(EXTRA_RUNNING, running)
      }
      context.sendBroadcast(intent)
    } catch (_: Exception) {
      return
    }
  }

  fun parseGuardStateChangedIntent(intent: Intent): Map<String, Boolean> {
    return mapOf(
      "connected" to intent.getBooleanExtra(EXTRA_CONNECTED, false),
      "running" to intent.getBooleanExtra(EXTRA_RUNNING, false),
    )
  }
}
