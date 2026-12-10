import { describe, expect, it } from 'vitest';
import type { AndroidManifest } from '@expo/config-plugins/build/android/Manifest';
import { applyAutoCaptureMainApplication, applyAutoCaptureManifest } from './withAutoCapture';

const LISTENER = 'expo.modules.autocapture.AutoCaptureNotificationListenerService';
const GUARD = 'expo.modules.autocapture.AutoCaptureGuardService';
const RECEIVER = 'expo.modules.autocapture.AutoCaptureBootReceiver';
const ALERT_RECEIVER = 'expo.modules.autocapture.AutoCaptureAlertReceiver';
const KEEP_ALIVE_RECEIVER = 'expo.modules.autocapture.AutoCaptureKeepAliveReceiver';
const AUTOCAPTURE_PROCESS = ':autocapture';

const SAMPLE_MAIN_APPLICATION_KT = `package com.kingonuoha01.app

import android.app.Application
import android.content.res.Configuration
import com.facebook.react.ReactApplication
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import expo.modules.ApplicationLifecycleDispatcher

class MainApplication : Application(), ReactApplication {
  override fun onCreate() {
    super.onCreate()
    loadReactNative(this)
    ApplicationLifecycleDispatcher.onApplicationCreate(this)
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    ApplicationLifecycleDispatcher.onConfigurationChanged(this, newConfig)
  }
}
`;

function blankManifest(): AndroidManifest {
  return {
    manifest: {
      $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
      'uses-permission': [],
      application: [{ $: { 'android:name': '.MainApplication' } }],
    },
  } as unknown as AndroidManifest;
}

function namesOf(entries: { $?: { 'android:name'?: string } }[] | undefined): string[] {
  return (entries ?? []).map(entry => entry.$?.['android:name'] ?? '');
}

describe('withAutoCapture manifest', () => {
  it('adds boot, foreground service, notice, full screen intent, and battery permissions only', () => {
    const out = applyAutoCaptureManifest(blankManifest());
    const permissions = ((out.manifest?.['uses-permission'] ?? []) as { $?: { 'android:name'?: string } }[]).map(
      entry => entry.$?.['android:name'],
    );
    for (const required of [
      'android.permission.RECEIVE_BOOT_COMPLETED',
      'android.permission.FOREGROUND_SERVICE',
      'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
      'android.permission.POST_NOTIFICATIONS',
      'android.permission.USE_FULL_SCREEN_INTENT',
      'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
    ]) {
      expect(permissions).toContain(required);
    }
    expect(permissions).not.toContain('android.permission.SYSTEM_ALERT_WINDOW');
    expect(permissions.some(name => (name ?? '').includes('SMS'))).toBe(false);
  });

  it('registers the listener, guard service with dataSync type, and boot receiver in :autocapture', () => {
    const out = applyAutoCaptureManifest(blankManifest());
    const app = (out.manifest?.application?.[0] ?? {}) as {
      service?: { $?: Record<string, string> }[];
      receiver?: { $?: Record<string, string>; 'intent-filter'?: unknown }[];
    };
    expect(namesOf(app.service)).toContain(LISTENER);
    expect(namesOf(app.service)).toContain(GUARD);
    const listener = app.service?.find(entry => entry.$?.['android:name'] === LISTENER);
    const guard = app.service?.find(entry => entry.$?.['android:name'] === GUARD);
    expect(listener?.$?.['android:process']).toBe(AUTOCAPTURE_PROCESS);
    expect(guard?.$?.['android:process']).toBe(AUTOCAPTURE_PROCESS);
    expect(guard?.$?.['android:foregroundServiceType']).toBe('dataSync');
    expect(namesOf(app.receiver)).toContain(RECEIVER);
    const boot = app.receiver?.find(entry => entry.$?.['android:name'] === RECEIVER);
    expect(boot?.$?.['android:process']).toBe(AUTOCAPTURE_PROCESS);
    expect(boot?.$?.['android:directBootAware']).toBe('true');
    const raw = JSON.stringify(out);
    expect(raw).toContain('android.intent.action.BOOT_COMPLETED');
    expect(raw).toContain('android.intent.action.LOCKED_BOOT_COMPLETED');
    expect(raw).toContain('android.intent.action.MY_PACKAGE_REPLACED');
  });

  it('registers the alert and keep-alive receivers unexported with no intent filter in :autocapture', () => {
    const out = applyAutoCaptureManifest(blankManifest());
    const app = (out.manifest?.application?.[0] ?? {}) as {
      service?: { $?: Record<string, string> }[];
      receiver?: { $?: Record<string, string>; 'intent-filter'?: unknown }[];
    };
    expect(namesOf(app.receiver)).toContain(ALERT_RECEIVER);
    expect(namesOf(app.receiver)).toContain(KEEP_ALIVE_RECEIVER);
    const alert = app.receiver?.find(entry => entry.$?.['android:name'] === ALERT_RECEIVER);
    const keepAlive = app.receiver?.find(entry => entry.$?.['android:name'] === KEEP_ALIVE_RECEIVER);
    expect(alert?.$?.['android:exported']).toBe('false');
    expect(alert?.$?.['android:process']).toBe(AUTOCAPTURE_PROCESS);
    expect(alert?.['intent-filter']).toBeUndefined();
    expect(keepAlive?.$?.['android:exported']).toBe('false');
    expect(keepAlive?.$?.['android:process']).toBe(AUTOCAPTURE_PROCESS);
    expect(keepAlive?.['intent-filter']).toBeUndefined();
  });

  it('is idempotent across repeated prebuild passes', () => {
    const once = applyAutoCaptureManifest(blankManifest());
    const before = JSON.stringify(once);
    const twice = applyAutoCaptureManifest(once);
    expect(JSON.stringify(twice)).toBe(before);
  });
});

describe('withAutoCapture MainApplication process guard', () => {
  it('returns early after super.onCreate() in :autocapture before React Native or Expo init', () => {
    const out = applyAutoCaptureMainApplication(SAMPLE_MAIN_APPLICATION_KT, 'kt');
    const superIndex = out.indexOf('super.onCreate()');
    const guardIndex = out.indexOf('autoCaptureProcess.endsWith(":autocapture")');
    const loadRnIndex = out.indexOf('loadReactNative(this)');
    const dispatcherIndex = out.indexOf('ApplicationLifecycleDispatcher.onApplicationCreate(this)');

    expect(superIndex).toBeGreaterThan(-1);
    expect(guardIndex).toBeGreaterThan(superIndex);
    expect(guardIndex).toBeLessThan(loadRnIndex);
    expect(guardIndex).toBeLessThan(dispatcherIndex);
    expect(out).toContain('android.app.Application.getProcessName()');
    expect(out).toContain('/proc/self/cmdline');
  });

  it('also guards onConfigurationChanged in :autocapture before ApplicationLifecycleDispatcher', () => {
    const out = applyAutoCaptureMainApplication(SAMPLE_MAIN_APPLICATION_KT, 'kt');
    const superConfigIndex = out.indexOf('super.onConfigurationChanged(newConfig)');
    const configGuardIndex = out.indexOf('expo-auto-capture-config-guard');
    const dispatcherConfigIndex = out.indexOf('ApplicationLifecycleDispatcher.onConfigurationChanged(this, newConfig)');

    expect(superConfigIndex).toBeGreaterThan(-1);
    expect(configGuardIndex).toBeGreaterThan(superConfigIndex);
    expect(configGuardIndex).toBeLessThan(dispatcherConfigIndex);
  });

  it('is idempotent across repeated prebuild passes', () => {
    const once = applyAutoCaptureMainApplication(SAMPLE_MAIN_APPLICATION_KT, 'kt');
    const twice = applyAutoCaptureMainApplication(once, 'kt');
    expect(twice).toBe(once);
  });
});
