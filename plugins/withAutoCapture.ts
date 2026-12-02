import {
  AndroidConfig,
  CodeGenerator,
  withAndroidManifest,
  withMainApplication,
  type ConfigPlugin,
} from '@expo/config-plugins';
import type { AndroidManifest, ManifestApplication } from '@expo/config-plugins/build/android/Manifest';

const LISTENER_SERVICE = 'expo.modules.autocapture.AutoCaptureNotificationListenerService';
const GUARD_SERVICE = 'expo.modules.autocapture.AutoCaptureGuardService';
const BOOT_RECEIVER = 'expo.modules.autocapture.AutoCaptureBootReceiver';
const ALERT_RECEIVER = 'expo.modules.autocapture.AutoCaptureAlertReceiver';
const KEEP_ALIVE_RECEIVER = 'expo.modules.autocapture.AutoCaptureKeepAliveReceiver';
const AUTOCAPTURE_PROCESS = ':autocapture';
const LISTENER_PERMISSION = 'android.permission.BIND_NOTIFICATION_LISTENER_SERVICE';
const LISTENER_ACTION = 'android.service.notification.NotificationListenerService';
const BOOT_COMPLETED_ACTION = 'android.intent.action.BOOT_COMPLETED';
const LOCKED_BOOT_COMPLETED_ACTION = 'android.intent.action.LOCKED_BOOT_COMPLETED';
const MY_PACKAGE_REPLACED_ACTION = 'android.intent.action.MY_PACKAGE_REPLACED';
const GUARD_FOREGROUND_TYPE = 'dataSync';
const MAIN_APPLICATION_GUARD_TAG = 'expo-auto-capture-process-guard';
const MAIN_APPLICATION_CONFIG_GUARD_TAG = 'expo-auto-capture-config-guard';

// Phase 14 + Phase 17 + Phase 19 manifest surface. Isolates all five native
// auto-capture components into the lightweight :autocapture process so Android
// and HyperOS LMKD keep the notification listener resident without loading the
// React Native runtime. Never adds SYSTEM_ALERT_WINDOW (blocked in app.json,
// DEC-14-05), SMS permissions, or any network destination.
const REQUIRED_PERMISSIONS = [
  'android.permission.RECEIVE_BOOT_COMPLETED',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.USE_FULL_SCREEN_INTENT',
  'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
];

const KOTLIN_PROCESS_GUARD = [
  '    val autoCaptureProcess = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {',
  '      android.app.Application.getProcessName() ?: ""',
  '    } else {',
  '      try {',
  '        java.io.File("/proc/self/cmdline").readText().trim(\'\\u0000\', \' \', \'\\n\', \'\\r\')',
  '      } catch (_: Exception) {',
  '        ""',
  '      }',
  '    }',
  '    if (autoCaptureProcess.endsWith(":autocapture")) {',
  '      return',
  '    }',
].join('\n');

const JAVA_PROCESS_GUARD = [
  '    String autoCaptureProcess = "";',
  '    if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {',
  '      String resolved = android.app.Application.getProcessName();',
  '      autoCaptureProcess = resolved != null ? resolved : "";',
  '    } else {',
  '      try (java.io.BufferedReader reader = new java.io.BufferedReader(new java.io.FileReader("/proc/self/cmdline"))) {',
  '        String line = reader.readLine();',
  '        autoCaptureProcess = line != null ? line.replace("\\u0000", "").trim() : "";',
  '      } catch (Exception ignored) {',
  '        autoCaptureProcess = "";',
  '      }',
  '    }',
  '    if (autoCaptureProcess.endsWith(":autocapture")) {',
  '      return;',
  '    }',
].join('\n');

type ManifestEntry = Record<string, unknown> & { $?: Record<string, string> };

function servicesOf(application: ManifestApplication): ManifestEntry[] {
  const existing = (application as unknown as { service?: ManifestEntry[] }).service ?? [];
  (application as unknown as { service: ManifestEntry[] }).service = existing;
  return existing;
}

function receiversOf(application: ManifestApplication): ManifestEntry[] {
  const existing = (application as unknown as { receiver?: ManifestEntry[] }).receiver ?? [];
  (application as unknown as { receiver: ManifestEntry[] }).receiver = existing;
  return existing;
}

function findByName(entries: ManifestEntry[], name: string): ManifestEntry | undefined {
  return entries.find(entry => entry.$?.['android:name'] === name);
}

function ensureProcessAttribute(entry: ManifestEntry): void {
  entry.$ = {
    ...(entry.$ ?? {}),
    'android:process': AUTOCAPTURE_PROCESS,
  };
}

// Pure manifest transform, exported for pinning tests. Idempotent: a second
// prebuild pass adds nothing and preserves :autocapture isolation on all five
// native capture components.
export function applyAutoCaptureManifest(manifest: AndroidManifest): AndroidManifest {
  for (const permission of REQUIRED_PERMISSIONS) {
    AndroidConfig.Permissions.ensurePermission(manifest, permission);
  }
  const application = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
  const services = servicesOf(application);

  const existingListener = findByName(services, LISTENER_SERVICE);
  if (existingListener) {
    ensureProcessAttribute(existingListener);
  } else {
    services.push({
      $: {
        'android:name': LISTENER_SERVICE,
        'android:permission': LISTENER_PERMISSION,
        'android:exported': 'true',
        'android:process': AUTOCAPTURE_PROCESS,
      },
      'intent-filter': [{ action: [{ $: { 'android:name': LISTENER_ACTION } }] }],
    });
  }

  const existingGuard = findByName(services, GUARD_SERVICE);
  if (existingGuard) {
    ensureProcessAttribute(existingGuard);
  } else {
    services.push({
      $: {
        'android:name': GUARD_SERVICE,
        'android:exported': 'false',
        'android:foregroundServiceType': GUARD_FOREGROUND_TYPE,
        'android:process': AUTOCAPTURE_PROCESS,
      },
    });
  }

  const receivers = receiversOf(application);

  const existingBoot = findByName(receivers, BOOT_RECEIVER);
  if (existingBoot) {
    ensureProcessAttribute(existingBoot);
  } else {
    receivers.push({
      $: {
        'android:name': BOOT_RECEIVER,
        'android:exported': 'true',
        'android:directBootAware': 'true',
        'android:process': AUTOCAPTURE_PROCESS,
      },
      'intent-filter': [
        {
          action: [
            { $: { 'android:name': BOOT_COMPLETED_ACTION } },
            { $: { 'android:name': LOCKED_BOOT_COMPLETED_ACTION } },
            { $: { 'android:name': MY_PACKAGE_REPLACED_ACTION } },
          ],
        },
      ],
    });
  }

  // Phase 14 M2 alert action receiver. Answers only explicit internal
  // broadcasts from the detection alert actions, so no intent filter and no
  // export: nothing outside this app can reach it.
  const existingAlert = findByName(receivers, ALERT_RECEIVER);
  if (existingAlert) {
    ensureProcessAttribute(existingAlert);
  } else {
    receivers.push({
      $: {
        'android:name': ALERT_RECEIVER,
        'android:exported': 'false',
        'android:process': AUTOCAPTURE_PROCESS,
      },
    });
  }

  // Phase 17/19 keep-alive alarm receiver. Triggered only by explicit internal
  // AlarmManager PendingIntents inside :autocapture to rebind the listener.
  const existingKeepAlive = findByName(receivers, KEEP_ALIVE_RECEIVER);
  if (existingKeepAlive) {
    ensureProcessAttribute(existingKeepAlive);
  } else {
    receivers.push({
      $: {
        'android:name': KEEP_ALIVE_RECEIVER,
        'android:exported': 'false',
        'android:process': AUTOCAPTURE_PROCESS,
      },
    });
  }

  return manifest;
}

// Pure MainApplication transform, exported for pinning tests. Idempotent via
// CodeGenerator.mergeContents: when Android starts the :autocapture process,
// MainApplication.onCreate() and onConfigurationChanged() return right after
// super so React Native and Expo ApplicationLifecycleDispatcher never load in
// the lightweight listener process.
export function applyAutoCaptureMainApplication(contents: string, language: 'kt' | 'java' = 'kt'): string {
  const guardSource = language === 'java' ? JAVA_PROCESS_GUARD : KOTLIN_PROCESS_GUARD;
  const onCreateAnchor = language === 'java' ? /super\.onCreate\(\);/ : /super\.onCreate\(\)/;
  if (!onCreateAnchor.test(contents)) {
    return contents;
  }

  let updated = CodeGenerator.mergeContents({
    src: contents,
    newSrc: guardSource,
    tag: MAIN_APPLICATION_GUARD_TAG,
    anchor: onCreateAnchor,
    offset: 1,
    comment: '//',
  }).contents;

  const onConfigAnchor = language === 'java'
    ? /super\.onConfigurationChanged\([^)]*\);/
    : /super\.onConfigurationChanged\([^)]*\)/;
  if (onConfigAnchor.test(updated)) {
    updated = CodeGenerator.mergeContents({
      src: updated,
      newSrc: guardSource,
      tag: MAIN_APPLICATION_CONFIG_GUARD_TAG,
      anchor: onConfigAnchor,
      offset: 1,
      comment: '//',
    }).contents;
  }

  return updated;
}

const withAutoCapture: ConfigPlugin = config => {
  config = withAndroidManifest(config, configWithManifest => {
    configWithManifest.modResults = applyAutoCaptureManifest(configWithManifest.modResults);
    return configWithManifest;
  });

  config = withMainApplication(config, configWithMainApplication => {
    const language = configWithMainApplication.modResults.language === 'java' ? 'java' : 'kt';
    configWithMainApplication.modResults.contents = applyAutoCaptureMainApplication(
      configWithMainApplication.modResults.contents,
      language,
    );
    return configWithMainApplication;
  });

  return config;
};

export default withAutoCapture;
