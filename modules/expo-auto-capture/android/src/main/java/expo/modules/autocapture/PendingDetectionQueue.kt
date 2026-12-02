package expo.modules.autocapture

import android.content.Context
import org.json.JSONObject

// Capped ring buffer persisting parsed detection fields only through the
// cross-process file-locked IPC store when the JS runtime is backgrounded or
// unloaded. Never writes raw notification text or logs anything.
object PendingDetectionQueue {
  fun enqueue(context: Context, detection: AutoCaptureNativeParser.ParsedDetection): Boolean {
    return AutoCaptureFileStore.enqueuePendingDetection(context, toJson(detection))
  }

  fun consumeNext(context: Context): Map<String, Any?>? {
    while (true) {
      val head = AutoCaptureFileStore.consumeNextPendingDetection(context) ?: return null
      val mapped = toMap(head)
      if (mapped != null) return mapped
    }
  }

  private fun toJson(detection: AutoCaptureNativeParser.ParsedDetection): JSONObject {
    return JSONObject().apply {
      put("draftId", detection.draftId)
      put("sourceId", detection.sourceId)
      put("packageName", detection.packageName)
      put("appName", detection.appName)
      put("receivedAt", detection.receivedAt)
      put("amount", detection.amount)
      put("currency", detection.currency)
      put("kind", detection.kind)
      put("merchant", detection.merchant)
      if (detection.sourceName != null) {
        put("sourceName", detection.sourceName)
      } else {
        put("sourceName", JSONObject.NULL)
      }
      if (detection.confidence != null) {
        put("confidence", detection.confidence)
      } else {
        put("confidence", JSONObject.NULL)
      }
      put("directionAmbiguous", detection.directionAmbiguous)
      put("note", detection.note)
    }
  }

  private fun toMap(obj: JSONObject): Map<String, Any?>? {
    val draftId = obj.optString("draftId", "").trim()
    val packageName = obj.optString("packageName", "").trim()
    val merchant = obj.optString("merchant", "").trim()
    val currency = obj.optString("currency", "").trim()
    val kind = obj.optString("kind", "").trim()
    val receivedAt = obj.optLong("receivedAt", 0L)
    val amount = obj.optDouble("amount", Double.NaN)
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
    val sourceName = if (obj.isNull("sourceName")) null else obj.optString("sourceName", "").trim().takeIf { it.isNotEmpty() }
    val confidence = if (obj.isNull("confidence")) {
      null
    } else {
      val value = obj.optDouble("confidence", Double.NaN)
      value.takeIf { it.isFinite() && it > 0.0 && it <= 1.0 }
    }
    return mapOf(
      "draftId" to draftId,
      "sourceId" to obj.optString("sourceId", packageName),
      "packageName" to packageName,
      "appName" to obj.optString("appName", "Payment app"),
      "receivedAt" to receivedAt,
      "amount" to amount,
      "currency" to currency,
      "kind" to kind,
      "merchant" to merchant,
      "sourceName" to sourceName,
      "confidence" to confidence,
      "directionAmbiguous" to obj.optBoolean("directionAmbiguous", false),
      "note" to obj.optString("note", ""),
    )
  }
}
