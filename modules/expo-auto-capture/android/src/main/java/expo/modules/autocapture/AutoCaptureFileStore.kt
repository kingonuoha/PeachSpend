package expo.modules.autocapture

import android.content.Context
import android.os.Process
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.Locale

// Phase 19 M1 + Phase 20 M1 cross-process atomic JSON store shared safely
// between the main app process and the isolated :autocapture process. Uses an
// in-process mutex combined with FileChannel.lock() (preventing
// OverlappingFileLockException across threads while serializing access across
// OS processes) and atomic temp-file rename inside filesDir/autocapture_ipc/.
//
// Privacy rule: persists state flags, parsed detection fields, alert action
// ids, and SHA-256 notification/fingerprint dedupe digests only. Never stores
// raw notification text or logs anything.
object AutoCaptureFileStore {
  private const val IPC_DIR_NAME = "autocapture_ipc"
  private const val STATE_FILE_NAME = "state.json"
  private const val PENDING_DETECTIONS_FILE_NAME = "pending_detections.json"
  private const val ALERT_ACTIONS_FILE_NAME = "alert_actions.json"
  private const val SEEN_KEYS_FILE_NAME = "seen_keys.json"
  private const val FINGERPRINTS_FILE_NAME = "dedupe_fingerprints.json"

  private const val LEGACY_STATE_PREFS = "expo_auto_capture"
  private const val LEGACY_CAPTURE_ENABLED_KEY = "capture_enabled"
  private const val LEGACY_DETECTIONS_PREFS = "expo_auto_capture_pending_detections"
  private const val LEGACY_DETECTIONS_KEY = "pending_detections"
  private const val LEGACY_ALERT_ACTIONS_PREFS = "expo_auto_capture_alert_actions"

  private const val MAX_PENDING_DETECTIONS = 50
  private const val MAX_SEEN_KEYS = 200
  private const val MAX_FINGERPRINTS = 100
  const val CROSS_CHANNEL_DEDUP_WINDOW_MS = 15L * 60L * 1000L

  private val WHITESPACE_COLLAPSE_PATTERN = Regex("""\s+""")

  private val stateMutex = Any()
  private val pendingMutex = Any()
  private val alertActionsMutex = Any()
  private val seenKeysMutex = Any()
  private val fingerprintsMutex = Any()

  data class AutoCaptureState(
    val captureEnabled: Boolean = false,
    val listenerConnected: Boolean = false,
    val guardRunning: Boolean = false,
    val foregroundObserverActive: Boolean = false,
    val lastForceRebindAtMs: Long = 0L,
  )

  fun readState(context: Context): AutoCaptureState {
    val appContext = context.applicationContext
    return try {
      withCrossProcessLock(appContext, "state", stateMutex) { dir ->
        val (state, _) = readStateLocked(appContext, dir)
        state
      }
    } catch (_: Exception) {
      AutoCaptureState()
    }
  }

  fun updateState(
    context: Context,
    transform: (AutoCaptureState) -> AutoCaptureState,
  ): AutoCaptureState {
    val appContext = context.applicationContext
    return try {
      withCrossProcessLock(appContext, "state", stateMutex) { dir ->
        val (current, _) = readStateLocked(appContext, dir)
        val next = transform(current)
        writeStateLocked(dir, next)
        next
      }
    } catch (_: Exception) {
      AutoCaptureState()
    }
  }

  fun isCaptureEnabled(context: Context): Boolean = readState(context).captureEnabled

  fun setCaptureEnabled(context: Context, enabled: Boolean): AutoCaptureState {
    return updateState(context) { it.copy(captureEnabled = enabled) }
  }

  fun setListenerConnected(context: Context, connected: Boolean): AutoCaptureState {
    return updateState(context) { it.copy(listenerConnected = connected) }
  }

  fun setGuardRunning(context: Context, running: Boolean): AutoCaptureState {
    return updateState(context) { it.copy(guardRunning = running) }
  }

  fun setForegroundObserverActive(context: Context, active: Boolean) {
    updateState(context) { it.copy(foregroundObserverActive = active) }
  }

  // Atomically checks the 60-second cooldown across processes and records
  // lastForceRebindAtMs when eligible so concurrent callers never thrash
  // PackageManager component toggling.
  fun tryClaimForceRebind(
    context: Context,
    nowMs: Long = System.currentTimeMillis(),
    cooldownMs: Long = 60_000L,
  ): Boolean {
    val appContext = context.applicationContext
    return try {
      withCrossProcessLock(appContext, "state", stateMutex) { dir ->
        val (current, _) = readStateLocked(appContext, dir)
        val elapsed = nowMs - current.lastForceRebindAtMs
        if (current.lastForceRebindAtMs > 0L && elapsed in 0L until cooldownMs) {
          return@withCrossProcessLock false
        }
        writeStateLocked(dir, current.copy(lastForceRebindAtMs = nowMs))
        true
      }
    } catch (_: Exception) {
      false
    }
  }

  fun enqueuePendingDetection(context: Context, entry: JSONObject): Boolean {
    val draftId = entry.optString("draftId", "").trim()
    if (draftId.isEmpty()) return false
    val appContext = context.applicationContext
    return try {
      withCrossProcessLock(appContext, "pending_detections", pendingMutex) { dir ->
        val entries = readPendingDetectionsLocked(appContext, dir)
        for (i in 0 until entries.length()) {
          val existing = entries.optJSONObject(i) ?: continue
          if (existing.optString("draftId") == draftId) {
            return@withCrossProcessLock false
          }
        }
        while (entries.length() >= MAX_PENDING_DETECTIONS) {
          entries.remove(0)
        }
        entries.put(entry)
        writeAtomic(dir, PENDING_DETECTIONS_FILE_NAME, entries.toString())
        true
      }
    } catch (_: Exception) {
      false
    }
  }

  fun consumeNextPendingDetection(context: Context): JSONObject? {
    val appContext = context.applicationContext
    return try {
      withCrossProcessLock(appContext, "pending_detections", pendingMutex) { dir ->
        val entries = readPendingDetectionsLocked(appContext, dir)
        if (entries.length() == 0) return@withCrossProcessLock null
        var popped: JSONObject? = null
        while (entries.length() > 0 && popped == null) {
          popped = entries.optJSONObject(0)
          entries.remove(0)
        }
        writeAtomic(dir, PENDING_DETECTIONS_FILE_NAME, entries.toString())
        popped
      }
    } catch (_: Exception) {
      null
    }
  }

  fun recordAlertAction(
    context: Context,
    draftId: String,
    action: String,
    receivedAt: Long = System.currentTimeMillis(),
  ) {
    val cleanDraftId = draftId.trim()
    val cleanAction = action.trim()
    if (cleanDraftId.isEmpty() || cleanAction.isEmpty()) return
    val appContext = context.applicationContext
    try {
      withCrossProcessLock(appContext, "alert_actions", alertActionsMutex) { dir ->
        val root = readAlertActionsLocked(appContext, dir)
        val slot = JSONObject().apply {
          put("action", cleanAction)
          put("receivedAt", receivedAt)
        }
        root.put(cleanDraftId, slot)
        writeAtomic(dir, ALERT_ACTIONS_FILE_NAME, root.toString())
      }
    } catch (_: Exception) {
      return
    }
  }

  fun consumeNextAlertAction(context: Context): Map<String, String?>? {
    val appContext = context.applicationContext
    return try {
      withCrossProcessLock(appContext, "alert_actions", alertActionsMutex) { dir ->
        val root = readAlertActionsLocked(appContext, dir)
        val invalidKeys = mutableListOf<String>()
        val candidates = mutableListOf<Triple<String, String, Long>>()
        val keys = root.keys()
        while (keys.hasNext()) {
          val draftId = keys.next()
          val slot = root.optJSONObject(draftId)
          val action = slot?.optString("action", "")?.trim().orEmpty()
          val receivedAt = slot?.optLong("receivedAt", 0L) ?: 0L
          if (draftId.isBlank() || action.isEmpty()) {
            invalidKeys.add(draftId)
          } else {
            candidates.add(Triple(draftId, action, receivedAt))
          }
        }
        for (bad in invalidKeys) {
          root.remove(bad)
        }
        if (candidates.isEmpty()) {
          if (invalidKeys.isNotEmpty()) {
            writeAtomic(dir, ALERT_ACTIONS_FILE_NAME, root.toString())
          }
          return@withCrossProcessLock null
        }
        candidates.sortBy { if (it.third > 0L) it.third else Long.MAX_VALUE }
        val (draftId, action, receivedAt) = candidates.first()
        root.remove(draftId)
        writeAtomic(dir, ALERT_ACTIONS_FILE_NAME, root.toString())
        mapOf(
          "draftId" to draftId,
          "action" to action,
          "receivedAt" to receivedAt.toString(),
        )
      }
    } catch (_: Exception) {
      null
    }
  }

  fun sha256Hex(input: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
    val sb = StringBuilder(digest.size * 2)
    for (byte in digest) {
      val value = byte.toInt() and 0xFF
      if (value < 16) sb.append('0')
      sb.append(value.toString(16))
    }
    return sb.toString()
  }

  // Atomically checks whether a SHA-256 notification digest was already seen
  // and records it in the capped 200-entry ring buffer when new. Returns true
  // if this notification has not been processed before.
  fun markSeenIfNew(context: Context, keyHash: String): Boolean {
    val cleanHash = keyHash.trim()
    if (cleanHash.isEmpty()) return false
    val appContext = context.applicationContext
    return try {
      withCrossProcessLock(appContext, "seen_keys", seenKeysMutex) { dir ->
        val entries = readJsonArray(File(dir, SEEN_KEYS_FILE_NAME))
        for (i in 0 until entries.length()) {
          if (entries.optString(i) == cleanHash) {
            return@withCrossProcessLock false
          }
        }
        entries.put(cleanHash)
        while (entries.length() > MAX_SEEN_KEYS) {
          entries.remove(0)
        }
        writeAtomic(dir, SEEN_KEYS_FILE_NAME, entries.toString())
        true
      }
    } catch (_: Exception) {
      true
    }
  }

  // Computes a privacy-preserving SHA-256 hex digest over normalized parsed
  // fields only so push + SMS twins for the same transaction collapse within
  // the 15-minute cross-channel window without persisting raw text.
  fun buildCrossChannelFingerprint(
    kind: String,
    currency: String,
    amount: Double,
    merchant: String,
  ): String {
    val normalizedKind = kind.trim().lowercase(Locale.US)
    val normalizedCurrency = currency.trim().uppercase(Locale.US)
    val normalizedAmount = String.format(Locale.US, "%.2f", amount)
    val normalizedMerchant = merchant.trim().lowercase(Locale.US).replace(WHITESPACE_COLLAPSE_PATTERN, " ")
    return sha256Hex("$normalizedKind|$normalizedCurrency|$normalizedAmount|$normalizedMerchant")
  }

  // Atomically checks whether a cross-channel transaction fingerprint digest
  // already arrived within the 15-minute TTL window. Prunes expired entries,
  // stores ONLY SHA-256 hex digest + receivedAtMs (never raw notification
  // text), and caps the ring buffer at 100 entries.
  fun markFingerprintIfNew(
    context: Context,
    fingerprintHash: String,
    receivedAtMs: Long,
    nowMs: Long = System.currentTimeMillis(),
  ): Boolean {
    val cleanHash = fingerprintHash.trim()
    if (cleanHash.isEmpty()) return false
    val effectiveAt = if (receivedAtMs > 0L) receivedAtMs else nowMs
    val cutoff = nowMs - CROSS_CHANNEL_DEDUP_WINDOW_MS
    val appContext = context.applicationContext
    return try {
      withCrossProcessLock(appContext, "dedupe_fingerprints", fingerprintsMutex) { dir ->
        val existing = readJsonArray(File(dir, FINGERPRINTS_FILE_NAME))
        val retained = JSONArray()
        var isDuplicate = false
        for (i in 0 until existing.length()) {
          val obj = existing.optJSONObject(i) ?: continue
          val hash = obj.optString("hash", "").trim()
          val at = obj.optLong("receivedAtMs", 0L)
          if (hash.isEmpty() || at <= 0L) continue
          val withinTwinWindow = kotlin.math.abs(effectiveAt - at) <= CROSS_CHANNEL_DEDUP_WINDOW_MS
          if (hash == cleanHash && withinTwinWindow) {
            isDuplicate = true
          }
          if (at >= cutoff || withinTwinWindow) {
            retained.put(obj)
          }
        }
        if (isDuplicate) {
          if (retained.length() != existing.length()) {
            writeAtomic(dir, FINGERPRINTS_FILE_NAME, retained.toString())
          }
          return@withCrossProcessLock false
        }
        val entry = JSONObject().apply {
          put("hash", cleanHash)
          put("receivedAtMs", effectiveAt)
        }
        retained.put(entry)
        while (retained.length() > MAX_FINGERPRINTS) {
          retained.remove(0)
        }
        writeAtomic(dir, FINGERPRINTS_FILE_NAME, retained.toString())
        true
      }
    } catch (_: Exception) {
      true
    }
  }

  private fun readStateLocked(context: Context, dir: File): Pair<AutoCaptureState, Boolean> {
    val file = File(dir, STATE_FILE_NAME)
    val obj = readJsonObject(file)
    val alreadyMigrated = obj.optBoolean("migratedLegacyPrefs", false)
    var state = AutoCaptureState(
      captureEnabled = obj.optBoolean("captureEnabled", false),
      listenerConnected = obj.optBoolean("listenerConnected", false),
      guardRunning = obj.optBoolean("guardRunning", false),
      foregroundObserverActive = obj.optBoolean("foregroundObserverActive", false),
      lastForceRebindAtMs = obj.optLong("lastForceRebindAtMs", 0L),
    )
    if (!alreadyMigrated) {
      val migrated = migrateLegacyStateEnabled(context)
      if (!file.exists() && migrated != null) {
        state = state.copy(captureEnabled = migrated)
      }
      writeStateLocked(dir, state)
    }
    return Pair(state, true)
  }

  private fun writeStateLocked(dir: File, state: AutoCaptureState) {
    val obj = JSONObject().apply {
      put("captureEnabled", state.captureEnabled)
      put("listenerConnected", state.listenerConnected)
      put("guardRunning", state.guardRunning)
      put("foregroundObserverActive", state.foregroundObserverActive)
      put("lastForceRebindAtMs", state.lastForceRebindAtMs)
      put("migratedLegacyPrefs", true)
    }
    writeAtomic(dir, STATE_FILE_NAME, obj.toString())
  }

  private fun migrateLegacyStateEnabled(context: Context): Boolean? {
    return try {
      val prefs = context.getSharedPreferences(LEGACY_STATE_PREFS, Context.MODE_PRIVATE)
      if (!prefs.contains(LEGACY_CAPTURE_ENABLED_KEY)) return null
      val value = prefs.getBoolean(LEGACY_CAPTURE_ENABLED_KEY, false)
      prefs.edit().remove(LEGACY_CAPTURE_ENABLED_KEY).commit()
      value
    } catch (_: Exception) {
      null
    }
  }

  private fun readPendingDetectionsLocked(context: Context, dir: File): JSONArray {
    val file = File(dir, PENDING_DETECTIONS_FILE_NAME)
    val entries = readJsonArray(file)
    val legacyRaw = try {
      val prefs = context.getSharedPreferences(LEGACY_DETECTIONS_PREFS, Context.MODE_PRIVATE)
      val raw = prefs.getString(LEGACY_DETECTIONS_KEY, null)
      if (raw != null) {
        prefs.edit().remove(LEGACY_DETECTIONS_KEY).commit()
      }
      raw
    } catch (_: Exception) {
      null
    }
    if (!legacyRaw.isNullOrBlank()) {
      val legacyArray = try {
        JSONArray(legacyRaw)
      } catch (_: Exception) {
        JSONArray()
      }
      val seenIds = mutableSetOf<String>()
      for (i in 0 until entries.length()) {
        entries.optJSONObject(i)?.optString("draftId")?.takeIf { it.isNotBlank() }?.let { seenIds.add(it) }
      }
      var merged = false
      for (i in 0 until legacyArray.length()) {
        val item = legacyArray.optJSONObject(i) ?: continue
        val draftId = item.optString("draftId", "").trim()
        if (draftId.isEmpty() || seenIds.contains(draftId)) continue
        while (entries.length() >= MAX_PENDING_DETECTIONS) {
          entries.remove(0)
        }
        entries.put(item)
        seenIds.add(draftId)
        merged = true
      }
      if (merged) {
        writeAtomic(dir, PENDING_DETECTIONS_FILE_NAME, entries.toString())
      }
    }
    return entries
  }

  private fun readAlertActionsLocked(context: Context, dir: File): JSONObject {
    val file = File(dir, ALERT_ACTIONS_FILE_NAME)
    val root = readJsonObject(file)
    val legacyEntries = try {
      val prefs = context.getSharedPreferences(LEGACY_ALERT_ACTIONS_PREFS, Context.MODE_PRIVATE)
      val snapshot = prefs.all.toMap()
      if (snapshot.isNotEmpty()) {
        prefs.edit().clear().commit()
      }
      snapshot
    } catch (_: Exception) {
      emptyMap()
    }
    if (legacyEntries.isNotEmpty()) {
      var merged = false
      for ((key, value) in legacyEntries) {
        if (value !is String) continue
        val draftId = key.removePrefix("draft:").trim()
        val parts = value.split("|")
        val action = parts.getOrNull(0)?.trim().orEmpty()
        val receivedAt = parts.getOrNull(1)?.toLongOrNull() ?: 0L
        if (draftId.isEmpty() || action.isEmpty()) continue
        val existing = root.optJSONObject(draftId)
        val existingAt = existing?.optLong("receivedAt", 0L) ?: -1L
        if (existing == null || receivedAt > existingAt) {
          root.put(
            draftId,
            JSONObject().apply {
              put("action", action)
              put("receivedAt", receivedAt)
            },
          )
          merged = true
        }
      }
      if (merged) {
        writeAtomic(dir, ALERT_ACTIONS_FILE_NAME, root.toString())
      }
    }
    return root
  }

  private fun ensureDir(context: Context): File {
    val dir = File(context.filesDir, IPC_DIR_NAME)
    if (!dir.exists()) {
      dir.mkdirs()
    }
    return dir
  }

  private inline fun <T> withCrossProcessLock(
    context: Context,
    lockName: String,
    mutex: Any,
    block: (File) -> T,
  ): T {
    return synchronized(mutex) {
      val dir = ensureDir(context)
      val lockFile = File(dir, "$lockName.lock")
      RandomAccessFile(lockFile, "rw").use { raf ->
        raf.channel.use { channel ->
          val fileLock = channel.lock()
          try {
            block(dir)
          } finally {
            try {
              fileLock.release()
            } catch (_: Exception) {
              // Ignore unlock errors during teardown.
            }
          }
        }
      }
    }
  }

  private fun readJsonObject(file: File): JSONObject {
    if (!file.exists()) return JSONObject()
    return try {
      val raw = file.readText(Charsets.UTF_8)
      if (raw.isBlank()) JSONObject() else JSONObject(raw)
    } catch (_: Exception) {
      JSONObject()
    }
  }

  private fun readJsonArray(file: File): JSONArray {
    if (!file.exists()) return JSONArray()
    return try {
      val raw = file.readText(Charsets.UTF_8)
      if (raw.isBlank()) JSONArray() else JSONArray(raw)
    } catch (_: Exception) {
      JSONArray()
    }
  }

  private fun writeAtomic(dir: File, fileName: String, content: String) {
    val target = File(dir, fileName)
    val temp = File(dir, "$fileName.${Process.myPid()}.${Process.myTid()}.tmp")
    try {
      FileOutputStream(temp).use { fos ->
        fos.write(content.toByteArray(Charsets.UTF_8))
        fos.flush()
        try {
          fos.fd.sync()
        } catch (_: Exception) {
          // Best-effort sync on devices whose filesystems restrict fsync.
        }
      }
      if (!temp.renameTo(target)) {
        if (target.exists()) {
          target.delete()
        }
        if (!temp.renameTo(target)) {
          temp.delete()
        }
      }
    } catch (_: Exception) {
      try {
        if (temp.exists()) temp.delete()
      } catch (_: Exception) {
        return
      }
    }
  }
}
