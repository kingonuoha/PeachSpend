package expo.modules.autocapture

import android.app.ActivityManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.service.notification.NotificationListenerService
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Locale

class AutoCaptureModule : Module() {
  private var registeredContext: Context? = null
  private var ipcReceiver: BroadcastReceiver? = null

  override fun definition() = ModuleDefinition {
    Name("ExpoAutoCapture")
    Events("onNotification", "onLiveDetection", "onAlertAction", "onDetectionQueued", "onGuardStateChanged")

    Function("supportsCrossProcessLiveEvents") {
      true
    }

    Function("supportsGuardStateEvents") {
      true
    }

    OnStartObserving("onNotification") {
      hasNotificationObserver = true
      syncForegroundObserverFlag(appContext.reactContext)
    }

    OnStopObserving("onNotification") {
      hasNotificationObserver = false
      syncForegroundObserverFlag(appContext.reactContext)
    }

    OnStartObserving("onLiveDetection") {
      hasLiveDetectionObserver = true
      syncForegroundObserverFlag(appContext.reactContext)
    }

    OnStopObserving("onLiveDetection") {
      hasLiveDetectionObserver = false
      syncForegroundObserverFlag(appContext.reactContext)
    }

    AsyncFunction("getPermissionState") { mapOf(
      "status" to if (isListenerEnabled()) "granted" else "denied",
      "canRequest" to false,
    ) }

    AsyncFunction("getSupportedSources") {
      supportedPackages.map { packageName ->
        mapOf(
          "id" to sourceId(packageName),
          "packageName" to packageName,
          "displayName" to displayNames[packageName]!!,
          "status" to if (isPackageInstalled(packageName)) "active" else "not_detected",
        )
      }
    }

    AsyncFunction("openSystemSettings") {
      appContext.reactContext?.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    AsyncFunction("setLifecycle") { enabled: Boolean, permission: String ->
      val context = appContext.reactContext
      val granted = enabled && permission == "granted"
      if (context != null) {
        AutoCaptureFileStore.setCaptureEnabled(context, granted)
      }
      syncGuardService(context, granted)
      if (context != null) {
        if (granted) {
          val listenerGranted = isListenerEnabled(context)
          val state = AutoCaptureFileStore.readState(context)
          val connected = isAutoCaptureProcessAlive(context) && state.listenerConnected
          if (listenerGranted) {
            if (!connected) {
              requestListenerRebind(context)
            } else {
              AutoCaptureIpc.sendScanActiveBroadcast(context)
            }
          }
          AutoCaptureKeepAliveScheduler.schedule(context)
        } else {
          AutoCaptureKeepAliveScheduler.cancel(context)
        }
      }
    }

    AsyncFunction("getBatteryExemption") {
      mapOf("exempt" to isBatteryExempt(appContext.reactContext))
    }

    AsyncFunction("openBatterySettings") {
      openBatterySettings(appContext.reactContext)
    }

    AsyncFunction("openAutostartSettings") {
      openAutostartSettings(appContext.reactContext)
    }

    // Phase 14 M2 rich detection alert. Posts an expanded custom notification
    // with Confirm, Edit, and Remind later actions. All strings arrive
    // preformatted (parsed fields only); nothing is logged here.
    AsyncFunction("showDetectionAlert") { draftId: String, merchant: String, amountText: String, sourceLabel: String, timeText: String ->
      val context = appContext.reactContext
      mapOf("posted" to (context?.let { AutoCaptureDetectionAlert.show(it, draftId, merchant, amountText, sourceLabel, timeText) } ?: false))
    }

    AsyncFunction("cancelDetectionAlert") { draftId: String ->
      appContext.reactContext?.let { AutoCaptureDetectionAlert.cancel(it, draftId) }
    }

    // Drains one durable receiver action per call, oldest first, from the
    // cross-process file-locked IPC store. Returns null when empty.
    AsyncFunction("consumePendingAlertAction") {
      val context = appContext.reactContext
      context?.let { AutoCaptureAlertReceiver.consumePendingAction(it) }
    }

    // Drains one parsed native detection record per call, oldest first, from
    // the cross-process file-locked IPC store. Returns null when empty.
    AsyncFunction("consumePendingNativeDetections") {
      val context = appContext.reactContext
      context?.let { PendingDetectionQueue.consumeNext(it) }
    }

    // Phase 14 M1 / Phase 17 / Phase 19 setup state for S-22. Verifies whether
    // the isolated :autocapture process is actually alive via ActivityManager
    // so a HyperOS SIGKILL without onListenerDisconnected/onDestroy never
    // reports stale connected=true or running=true.
    AsyncFunction("getGuardState") {
      val context = appContext.reactContext
      val state = context?.let(AutoCaptureFileStore::readState) ?: AutoCaptureFileStore.AutoCaptureState()
      val captureEnabled = state.captureEnabled
      val listenerGranted = context?.let(::isListenerEnabled) ?: false
      val processAlive = context?.let(::isAutoCaptureProcessAlive) ?: false
      val connected = processAlive && state.listenerConnected
      val running = processAlive && state.guardRunning
      if (context != null && !processAlive && (state.listenerConnected || state.guardRunning)) {
        AutoCaptureFileStore.updateState(context) { current ->
          current.copy(listenerConnected = false, guardRunning = false)
        }
      }
      if (context != null && captureEnabled && listenerGranted && !connected) {
        requestListenerRebind(context)
      }
      mapOf(
        "running" to running,
        "connected" to connected,
        "captureEnabled" to captureEnabled,
        "listenerGranted" to listenerGranted,
      )
    }

    OnCreate {
      listener = this@AutoCaptureModule
      appContext.reactContext?.let { ctx ->
        AutoCaptureKeepAliveScheduler.cancelLegacyWorkManager(ctx)
        registerInternalIpcReceiver(ctx)
      }
    }

    OnDestroy {
      hasNotificationObserver = false
      hasLiveDetectionObserver = false
      val ctx = registeredContext ?: appContext.reactContext
      if (ctx != null) {
        AutoCaptureFileStore.setForegroundObserverActive(ctx, false)
      }
      unregisterInternalIpcReceiver()
      if (listener === this@AutoCaptureModule) listener = null
    }
  }

  private fun registerInternalIpcReceiver(context: Context) {
    if (ipcReceiver != null) return
    val appCtx = context.applicationContext
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(recvContext: Context, intent: Intent) {
        handleInternalBroadcast(recvContext.applicationContext, intent)
      }
    }
    val filter = IntentFilter().apply {
      addAction(AutoCaptureIpc.ACTION_LIVE_DETECTION)
      addAction(AutoCaptureIpc.ACTION_ALERT_ACTION)
      addAction(AutoCaptureIpc.ACTION_DETECTION_QUEUED)
      addAction(AutoCaptureIpc.ACTION_GUARD_STATE_CHANGED)
    }
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        appCtx.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
      } else {
        @Suppress("UnspecifiedRegisterReceiverFlag")
        appCtx.registerReceiver(receiver, filter)
      }
      ipcReceiver = receiver
      registeredContext = appCtx
    } catch (_: Exception) {
      ipcReceiver = null
      registeredContext = null
    }
  }

  private fun unregisterInternalIpcReceiver() {
    val receiver = ipcReceiver ?: return
    val ctx = registeredContext
    ipcReceiver = null
    registeredContext = null
    if (ctx != null) {
      try {
        ctx.unregisterReceiver(receiver)
      } catch (_: Exception) {
        return
      }
    }
  }

  private fun handleInternalBroadcast(context: Context, intent: Intent) {
    if (intent.action == AutoCaptureIpc.ACTION_GUARD_STATE_CHANGED) {
      val payload = AutoCaptureIpc.parseGuardStateChangedIntent(intent)
      try {
        sendEvent("onGuardStateChanged", payload)
      } catch (_: Exception) {
        return
      }
      return
    }
    if (!AutoCaptureFileStore.isCaptureEnabled(context)) return
    when (intent.action) {
      AutoCaptureIpc.ACTION_LIVE_DETECTION -> {
        val parsed = AutoCaptureIpc.parseLiveDetectionIntent(intent) ?: return
        if (hasLiveDetectionObserver) {
          try {
            sendEvent("onLiveDetection", AutoCaptureIpc.toJsMap(parsed))
            return
          } catch (_: Exception) {
            // Fall through to durable background queue if bridge is tearing down.
          }
        }
        // Fallback so a detection in transit during backgrounding/lock never drops.
        enqueueAndAlertDetection(context, parsed, broadcastQueued = false)
        try {
          sendEvent("onDetectionQueued", mapOf("draftId" to parsed.draftId))
        } catch (_: Exception) {
          return
        }
      }
      AutoCaptureIpc.ACTION_ALERT_ACTION -> {
        val actionMap = AutoCaptureIpc.parseAlertActionIntent(intent) ?: return
        try {
          sendEvent("onAlertAction", actionMap)
        } catch (_: Exception) {
          return
        }
      }
      AutoCaptureIpc.ACTION_DETECTION_QUEUED -> {
        val draftId = intent.getStringExtra("draftId").orEmpty()
        try {
          sendEvent("onDetectionQueued", mapOf("draftId" to draftId))
        } catch (_: Exception) {
          return
        }
      }
    }
  }

  private fun syncForegroundObserverFlag(context: Context?) {
    if (context == null) return
    val active = hasLiveDetectionObserver || hasNotificationObserver
    AutoCaptureFileStore.setForegroundObserverActive(context, active)
  }

  private fun isListenerEnabled(): Boolean {
    return appContext.reactContext?.let(::isListenerEnabled) ?: false
  }

  private fun isPackageInstalled(packageName: String): Boolean = try {
    appContext.reactContext?.packageManager?.getApplicationInfo(packageName, 0) != null
  } catch (_: Exception) {
    false
  }

  companion object {
    private const val AUTOCAPTURE_PROCESS_SUFFIX = ":autocapture"
    private const val FORCE_REBIND_COOLDOWN_MS = 60_000L

    // Phase 20 M1 non-financial package blocklist. Mirrors
    // EXCLUDED_AUTO_CAPTURE_PACKAGES in app/data/AutoCaptureSource.ts exactly.
    private val excludedPackages = setOf(
      "com.whatsapp",
      "com.whatsapp.w4b",
      "org.telegram.messenger",
      "org.telegram.messenger.web",
      "com.facebook.orca",
      "com.facebook.katana",
      "com.facebook.lite",
      "com.instagram.android",
      "com.twitter.android",
      "com.snapchat.android",
      "com.discord",
      "com.zhiliaoapp.musically",
      "com.ss.android.ugc.trill",
      "com.linkedin.android",
      "com.reddit.frontpage",
      "com.viber.voip",
      "com.skype.raider",
      "com.imo.android.imoim",
      "com.imoapp.myimoapp",
      "jp.naver.line.android",
      "com.tencent.mm",
      "com.Slack",
      "com.microsoft.teams",
      "us.zoom.videomeetings",
      "com.android.chrome",
      "com.brave.browser",
      "org.mozilla.firefox",
      "com.microsoft.emmx",
      "com.opera.browser",
      "com.mi.globalbrowser",
      "com.spotify.music",
      "com.google.android.youtube",
      "com.google.android.apps.youtube.music",
      "com.netflix.mediaclient",
      "com.duolingo",
      "com.transsion.healthifit",
      "android",
      "com.android.systemui",
      "com.android.settings",
      "com.android.vending",
      "com.google.android.gms",
      "com.google.android.googlequicksearchbox",
      "com.google.android.apps.photos",
      "com.google.android.dialer",
      "com.android.incallui",
      "ng.mtn.nextgen",
      "com.airtel.africa.selfcare",
    )
    private val excludedPackagesLower = excludedPackages.map { it.lowercase(Locale.US) }.toSet()
    private val excludedPackagePrefixes = listOf(
      "com.xiaomi.",
      "com.miui.",
    )
    private val smsPackages = setOf(
      "com.android.mms",
      "com.google.android.apps.messaging",
      "com.samsung.android.messaging",
    )
    private val supportedPackages = listOf(
      "com.google.android.apps.walletnfcrel",
      "com.chase.sig.android",
      "com.paypal.android.p2pmobile",
      "com.squareup.cash",
      "com.accessbank.nextgen",
      "com.firstbank.firstmobile",
      "com.gtbank.gtworldv1",
      "com.uba.vericash",
      "com.ubanquity.redd.uba",
      "com.zenithBank.eazymoney",
      "com.interswitchng.www",
      "com.appzonegroup.fcmb",
      "com.ceva.ubmobile.stallion",
      "com.sterlingng.sterlingmobile",
      "com.wemabank.alat.prod",
      "com.StanbicMobile",
      "com.app.ecobank",
      "com.ecobank.mobileapp5",
      "team.opay.pay",
      "com.transsnet.palmpay",
      "com.moniepoint.personal",
      "com.moniepoint.business",
      "com.kudabank.app",
      "com.lenddo.mobile.paylater",
      "ng.com.fairmoney.fairmoney",
      "com.mypaga.customer",
      "com.chippercash",
      "com.vfd.app",
    )
    private val sourceIds = mapOf(
      "com.google.android.apps.walletnfcrel" to "google-wallet",
      "com.chase.sig.android" to "chase",
      "com.paypal.android.p2pmobile" to "paypal",
      "com.squareup.cash" to "cash-app",
      "com.accessbank.nextgen" to "access-bank",
      "com.firstbank.firstmobile" to "first-bank",
      "com.gtbank.gtworldv1" to "gtbank",
      "com.uba.vericash" to "uba",
      "com.ubanquity.redd.uba" to "uba-mobile-app",
      "com.zenithBank.eazymoney" to "zenith-bank",
      "com.interswitchng.www" to "fidelity-bank",
      "com.appzonegroup.fcmb" to "fcmb",
      "com.ceva.ubmobile.stallion" to "union-bank",
      "com.sterlingng.sterlingmobile" to "sterling-bank",
      "com.wemabank.alat.prod" to "wema-alat",
      "com.StanbicMobile" to "stanbic-ibtc",
      "com.app.ecobank" to "ecobank",
      "com.ecobank.mobileapp5" to "ecobank-mobile",
      "team.opay.pay" to "opay",
      "com.transsnet.palmpay" to "palmpay",
      "com.moniepoint.personal" to "moniepoint",
      "com.moniepoint.business" to "moniepoint-business",
      "com.kudabank.app" to "kuda",
      "com.lenddo.mobile.paylater" to "carbon",
      "ng.com.fairmoney.fairmoney" to "fairmoney",
      "com.mypaga.customer" to "paga",
      "com.chippercash" to "chipper-cash",
      "com.vfd.app" to "vbank",
    )
    private val displayNames = mapOf(
      "com.google.android.apps.walletnfcrel" to "Google Wallet",
      "com.chase.sig.android" to "Chase Mobile",
      "com.paypal.android.p2pmobile" to "PayPal",
      "com.squareup.cash" to "Cash App",
      "com.accessbank.nextgen" to "Access Bank",
      "com.firstbank.firstmobile" to "First Bank",
      "com.gtbank.gtworldv1" to "GTBank",
      "com.uba.vericash" to "UBA",
      "com.ubanquity.redd.uba" to "UBA Mobile App",
      "com.zenithBank.eazymoney" to "Zenith Bank",
      "com.interswitchng.www" to "Fidelity Bank",
      "com.appzonegroup.fcmb" to "FCMB",
      "com.ceva.ubmobile.stallion" to "Union Bank",
      "com.sterlingng.sterlingmobile" to "Sterling Bank",
      "com.wemabank.alat.prod" to "ALAT by Wema",
      "com.StanbicMobile" to "Stanbic IBTC",
      "com.app.ecobank" to "Ecobank",
      "com.ecobank.mobileapp5" to "Ecobank Mobile",
      "team.opay.pay" to "OPay",
      "com.transsnet.palmpay" to "PalmPay",
      "com.moniepoint.personal" to "Moniepoint",
      "com.moniepoint.business" to "Moniepoint Business",
      "com.kudabank.app" to "Kuda",
      "com.lenddo.mobile.paylater" to "Carbon",
      "ng.com.fairmoney.fairmoney" to "FairMoney",
      "com.mypaga.customer" to "Paga",
      "com.chippercash" to "Chipper Cash",
      "com.vfd.app" to "Vbank",
    )

    @Volatile
    private var listener: AutoCaptureModule? = null
    @Volatile
    private var hasNotificationObserver: Boolean = false
    @Volatile
    private var hasLiveDetectionObserver: Boolean = false

    fun isExcludedPackage(packageName: String): Boolean {
      val normalized = packageName.trim().lowercase(Locale.US)
      if (normalized.isEmpty()) return false
      if (excludedPackagesLower.contains(normalized)) return true
      return excludedPackagePrefixes.any { normalized.startsWith(it) }
    }

    fun isSmsPackage(packageName: String): Boolean {
      return smsPackages.contains(packageName.trim().lowercase(Locale.US))
    }

    fun isSupportedPackage(packageName: String): Boolean = supportedPackages.contains(packageName)
    fun sourceId(packageName: String): String = sourceIds[packageName] ?: packageName
    fun registryDisplayName(packageName: String): String? = displayNames[packageName]
    fun displayName(packageName: String): String = displayNames[packageName] ?: "Supported payment app"

    fun isCaptureEnabled(context: Context): Boolean = AutoCaptureFileStore.isCaptureEnabled(context)

    fun isAutoCaptureProcessAlive(context: Context): Boolean {
      val activityManager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return false
      val target = "${context.packageName}$AUTOCAPTURE_PROCESS_SUFFIX"
      val processes = try {
        activityManager.runningAppProcesses
      } catch (_: Exception) {
        null
      } ?: return false
      return processes.any { it.processName == target }
    }

    fun isMainProcessForeground(context: Context): Boolean {
      val activityManager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return false
      val mainProcess = context.packageName
      val processes = try {
        activityManager.runningAppProcesses
      } catch (_: Exception) {
        null
      } ?: return false
      return processes.any {
        it.processName == mainProcess &&
          it.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
      }
    }

    // Cross-process routing called from :autocapture. Sends ACTION_LIVE_DETECTION
    // (parsed fields only) ONLY when main is kernel-verified IMPORTANCE_FOREGROUND
    // AND state.foregroundObserverActive is true; otherwise enqueues durably,
    // posts the rich alert, broadcasts ACTION_DETECTION_QUEUED, and refreshes widget.
    fun routeParsedDetection(context: Context, parsed: AutoCaptureNativeParser.ParsedDetection) {
      val appContext = context.applicationContext
      val state = AutoCaptureFileStore.readState(appContext)
      if (!state.captureEnabled) return
      if (state.foregroundObserverActive && isMainProcessForeground(appContext)) {
        AutoCaptureIpc.sendLiveDetectionBroadcast(appContext, parsed)
        return
      }
      enqueueAndAlertDetection(appContext, parsed, broadcastQueued = true)
    }

    fun enqueueAndAlertDetection(
      context: Context,
      parsed: AutoCaptureNativeParser.ParsedDetection,
      broadcastQueued: Boolean = true,
    ) {
      val appContext = context.applicationContext
      val enqueued = PendingDetectionQueue.enqueue(appContext, parsed)
      if (!enqueued) return
      notifyHomeWidgetRefresh(appContext)
      val heading = if (parsed.kind == "income") "Income detected" else "Payment detected"
      AutoCaptureDetectionAlert.show(
        appContext,
        parsed.draftId,
        parsed.merchant,
        parsed.amountText,
        parsed.appName,
        parsed.timeText,
        heading,
      )
      if (broadcastQueued) {
        AutoCaptureIpc.sendDetectionQueuedBroadcast(appContext, parsed.draftId)
      }
    }

    fun isListenerEnabled(context: Context): Boolean {
      val enabled = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners") ?: return false
      val component = ComponentName(context, AutoCaptureNotificationListenerService::class.java)
      return enabled.split(":").contains(component.flattenToString())
    }

    // Phase 20 M1 throttled self-healing rebind. When enabled, granted, and
    // disconnected, toggles the listener component DISABLED -> ENABLED with
    // DONT_KILL_APP inside try/finally at most once per 60 seconds so Android
    // ManagedServices re-binds after an OS kill or APK update without ever
    // leaving the service disabled, then calls requestRebind().
    fun requestListenerRebind(context: Context?) {
      if (context == null) return
      val appContext = context.applicationContext
      val state = AutoCaptureFileStore.readState(appContext)
      if (!state.captureEnabled || !isListenerEnabled(appContext)) return
      val connected = isAutoCaptureProcessAlive(appContext) && state.listenerConnected
      if (connected) return

      val component = ComponentName(appContext, AutoCaptureNotificationListenerService::class.java)
      if (AutoCaptureFileStore.tryClaimForceRebind(appContext, System.currentTimeMillis(), FORCE_REBIND_COOLDOWN_MS)) {
        val pm = appContext.packageManager
        try {
          pm.setComponentEnabledSetting(
            component,
            PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
            PackageManager.DONT_KILL_APP,
          )
        } catch (_: Exception) {
          // Always re-enable in finally even if disable fails.
        } finally {
          try {
            pm.setComponentEnabledSetting(
              component,
              PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
              PackageManager.DONT_KILL_APP,
            )
          } catch (_: Exception) {
            // Best-effort restore so the service is never left disabled.
          }
        }
      }

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        try {
          NotificationListenerService.requestRebind(component)
        } catch (_: Exception) {
          return
        }
      }
    }

    private fun isBatteryExempt(context: Context?): Boolean {
      if (context == null) return false
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
      val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
      return try {
        power.isIgnoringBatteryOptimizations(context.packageName)
      } catch (_: Exception) {
        false
      }
    }

    private fun openBatterySettings(context: Context?) {
      if (context == null) return
      val direct = try {
        Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}"))
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      } catch (_: Exception) {
        null
      }
      try {
        if (direct != null) context.startActivity(direct)
      } catch (_: Exception) {
        try {
          context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
          return
        }
      }
    }

    private fun openAutostartSettings(context: Context?): Boolean {
      if (context == null) return false
      val candidates = listOf(
        ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
        ComponentName("com.miui.securitycenter", "com.miui.powercenter.PowerSettings"),
        ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
        ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"),
        ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"),
        ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
        ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
        ComponentName("com.oneplus.security", "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity"),
        ComponentName("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity"),
      )
      val pm = context.packageManager
      for (component in candidates) {
        val intent = Intent().apply {
          setComponent(component)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val resolvable = try {
          pm.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY) != null
        } catch (_: Exception) {
          false
        }
        if (resolvable) {
          try {
            context.startActivity(intent)
            return true
          } catch (_: Exception) {
            continue
          }
        }
      }
      return try {
        val fallback = Intent(
          Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
          Uri.fromParts("package", context.packageName, null),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(fallback)
        true
      } catch (_: Exception) {
        false
      }
    }

    private fun notifyHomeWidgetRefresh(context: Context) {
      try {
        val intent = Intent("expo.modules.homewidget.ACTION_REFRESH").apply {
          setPackage(context.packageName)
          setComponent(ComponentName(context.packageName, "expo.modules.homewidget.PeachSpendWidgetProvider"))
        }
        context.sendBroadcast(intent)
      } catch (_: Exception) {
        return
      }
    }

    private fun syncGuardService(context: Context?, enabled: Boolean) {
      if (context == null) return
      try {
        val guard = Intent(context, AutoCaptureGuardService::class.java)
        if (enabled) {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(guard)
          else context.startService(guard)
        } else {
          context.stopService(guard)
        }
      } catch (_: Exception) {
        return
      }
    }
  }
}
