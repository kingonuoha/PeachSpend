import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import {
  ArrowLeft,
  BatteryCharging,
  BatteryWarning,
  Bell,
  BellOff,
  Check,
  CircleAlert,
  ClipboardList,
  ExternalLink,
  PauseCircle,
  Search,
  Smartphone,
  Zap,
} from 'lucide-react-native';
import { useThemeStyles } from '../hooks/useThemeStyles';
import { CategoryTints, Radii, Spacing, Typography } from '../constants/tokens';
import { createNativeAutoCaptureAdapter, subscribeGuardStateChanged } from '../data/NativeAutoCaptureAdapter';
import { getAutostartGuide } from '../data/AutoCaptureSource';
import { buildDiagnosticActivity, type AutoCapturePermissionState, type AutoCaptureSourceDescriptor, type BatteryExemptionState, type CaptureEventStatus, type DiagnosticActivityState, type GuardServiceState } from '../data/contracts';
import { databaseService } from '../services/DatabaseService';
import { notificationService, type DeviceAlertPermissionState } from '../services/NotificationService';
import { PeachButton } from '../components/ui/PeachButton';
import { Skeleton } from '../components/ui/Skeleton';
import { useSettings } from '../components/ui/SettingsProvider';
import { formatCurrency } from '../utils/currency';
import { formatRelativeDateWithTime } from '../utils/dateFormat';

// Tablet ceiling for the settings column. Upper bound only, never a device width.
const MAX_CONTENT_WIDTH = 640;
// Fitts's Law floor from the locked pair (code.html lines 1390-1393): every
// interactive row and control stays at or above 44pt at every width.
const MIN_TOUCH_TARGET = 44;
// Single follow-up re-read after a disconnected getGuardState() triggers
// self-healing rebind, covering legacy builds without live onGuardStateChanged
// events while never starting a polling loop.
const REBIND_FOLLOW_UP_DELAY_MS = 1500;

// Human labels for the capture_events source column. Unknown values fall through
// to the raw code rather than a fabricated friendly name.
const CAPTURE_SOURCE_LABELS: Record<string, string> = {
  ocr: 'Receipt scan',
  share: 'Share sheet',
  manual: 'Manual entry',
  chat: 'Chat',
  import: 'Import',
  auto_capture: 'Auto-capture',
};

function describeSource(source: string): string {
  return CAPTURE_SOURCE_LABELS[source] ?? source;
}

function humanizeStatus(status: string): string {
  return status
    .split('_')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

// One-row loading mirror shared by the three diagnostic cards. Replaces the old
// centered spinner with the same chip, text-line, and tail-pill geometry the
// loaded rows use, so content lands inside the card with no layout shift. The row
// exposes one busy progressbar label so the loading state stays announced now that
// the old spinner text is gone.
function CardLoadingSkeleton({
  chipSize,
  tail,
  label,
}: {
  chipSize: number;
  tail: 'pill' | 'amountPill';
  label: string;
}) {
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityState={{ busy: true }}
      style={styles.loadingRow}
    >
      <Skeleton width={chipSize} height={chipSize} />
      <View style={[styles.flex, styles.skeletonStack]}>
        <Skeleton width="55%" height={12} />
        <Skeleton width="70%" height={10} />
      </View>
      {tail === 'amountPill' ? <Skeleton width={48} height={10} style={styles.activityAmount} /> : null}
      <Skeleton width={64} height={22} borderRadius={Radii.full} />
    </View>
  );
}

export default function AutoCaptureSettingsScreen() {
  const router = useRouter();
  const ts = useThemeStyles();
  const { settings, updateSetting } = useSettings();
  const [permission, setPermission] = useState<AutoCapturePermissionState | null>(null);
  const [sources, setSources] = useState<AutoCaptureSourceDescriptor[]>([]);
  const [activity, setActivity] = useState<DiagnosticActivityState | null>(null);
  const [battery, setBattery] = useState<BatteryExemptionState | null>(null);
  const [guard, setGuard] = useState<GuardServiceState | null>(null);
  // Phase 16 M1 device ping grant. Live POST_NOTIFICATIONS state on Android
  // 13 plus, read beside the listener state so the setup screen reports the
  // popup path honestly instead of assuming it. Null until the first read.
  const [devicePing, setDevicePing] = useState<DeviceAlertPermissionState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [toggleError, setToggleError] = useState(false);
  const adapter = useMemo(() => createNativeAutoCaptureAdapter(), []);
  const mountedRef = useRef(true);
  const followUpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearFollowUpTimer = useCallback(() => {
    if (followUpTimerRef.current) {
      clearTimeout(followUpTimerRef.current);
      followUpTimerRef.current = null;
    }
  }, []);

  const performRefresh = useCallback(async (): Promise<GuardServiceState | null> => {
    // Battery exemption and guard state only exist on Android builds with the
    // native module. Other platforms keep null so fallback values never render
    // as sensed claims.
    const isNative = adapter.capability === 'available';
    let resolvedGuard: GuardServiceState | null = null;
    try {
      const [nextPermission, nextSources, nextBattery, nextGuard, nextDevicePing] = await Promise.all([
        adapter.getPermissionState(),
        adapter.getSupportedSources(),
        isNative ? (adapter.getBatteryExemption?.() ?? Promise.resolve(null)) : Promise.resolve(null),
        isNative ? (adapter.getGuardState?.() ?? Promise.resolve(null)) : Promise.resolve(null),
        isNative ? notificationService.getDeviceAlertPermission() : Promise.resolve(null),
      ]);
      if (!mountedRef.current) return null;
      setPermission(nextPermission);
      setSources(nextSources);
      setBattery(nextBattery);
      setGuard(nextGuard);
      setDevicePing(nextDevicePing);
      setLoadError(false);
      resolvedGuard = nextGuard;
    } catch {
      if (!mountedRef.current) return null;
      setLoadError(true);
    }
    // Diagnostic Activity reads real capture_events through the data layer. On a
    // platform without the native listener there is nothing to read, so the card
    // keeps an honest unsupported message instead of a fixture log.
    if (adapter.capability === 'available') {
      try {
        const repository = await databaseService.getCaptureRepository();
        const nextActivity = buildDiagnosticActivity(await repository.listEvents());
        if (!mountedRef.current) return resolvedGuard;
        setActivity(nextActivity);
      } catch {
        if (!mountedRef.current) return resolvedGuard;
        setActivity({ status: 'unavailable', errorCode: 'activity_read_failed' });
      }
    } else if (mountedRef.current) {
      setActivity(null);
    }
    if (mountedRef.current) setLoading(false);
    return resolvedGuard;
  }, [adapter]);

  const refresh = useCallback(async (allowFollowUp = true) => {
    clearFollowUpTimer();
    const nextGuard = await performRefresh();
    if (
      allowFollowUp &&
      mountedRef.current &&
      adapter.capability === 'available' &&
      nextGuard !== null &&
      nextGuard.captureEnabled &&
      nextGuard.listenerGranted &&
      nextGuard.connected === false
    ) {
      followUpTimerRef.current = setTimeout(() => {
        followUpTimerRef.current = null;
        if (mountedRef.current) void performRefresh();
      }, REBIND_FOLLOW_UP_DELAY_MS);
    }
  }, [adapter, clearFollowUpTimer, performRefresh]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearFollowUpTimer();
    };
  }, [clearFollowUpTimer]);

  // Initial read on mount. The 0ms timer keeps the async read out of the render
  // body, matching the provider pattern used elsewhere in the app.
  useEffect(() => {
    const timer = setTimeout(() => { void refresh(true); }, 0);
    return () => clearTimeout(timer);
  }, [refresh]);

  // FR-22.1 / Peak-End rule: returning from the OS settings surface re-reads the
  // real permission state instead of showing a cached assumption.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') void refresh(true);
    });
    return () => subscription.remove();
  }, [refresh]);

  // Phase 20 M3 live guard state bridge: updates the connected banner the
  // moment Android binds or unbinds the listener in :autocapture. Degrades
  // cleanly to a no-op on legacy builds, iOS, web, and Expo Go.
  useEffect(() => {
    if (adapter.capability !== 'available') return;
    return subscribeGuardStateChanged(adapter, update => {
      if (!mountedRef.current) return;
      if (update.connected) {
        clearFollowUpTimer();
      }
      setGuard(prev => (prev ? { ...prev, connected: update.connected, running: update.running } : prev));
    });
  }, [adapter, clearFollowUpTimer]);

  const isAvailable = adapter.capability === 'available';
  const isUnsupported = adapter.capability === 'unsupported';
  const isGranted = permission?.status === 'granted';
  const masterEnabled = settings.auto_capture_enabled === 'true';
  // The pill reads Active only when the listener can actually run: master on and
  // OS access granted. Otherwise it reads Paused, so a retained grant behind an
  // un-granted permission never claims to be active.
  const listenerActive = masterEnabled && isGranted;
  const activeSourceCount = sources.filter(source => source.status === 'active').length;
  const successTint = ts.isDark ? CategoryTints.groceries.dark : CategoryTints.groceries.light;
  const neutralTint = ts.isDark ? CategoryTints.other.dark : CategoryTints.other.light;

  const activityGlyph = (status: CaptureEventStatus): string => {
    if (status === 'discarded') return '✕';
    if (status === 'duplicate_skipped') return '⟲';
    return '✓';
  };

  const activityTag = (status: CaptureEventStatus): { label: string; background: string; color: string } => {
    switch (status) {
      case 'confirmed':
        return { label: 'Confirmed', background: ts.raw.statusSuccessContainer, color: ts.raw.statusSuccessText };
      case 'discarded':
        return { label: 'Discarded', background: ts.raw.dangerSoft, color: ts.raw.dangerContainerText };
      case 'duplicate_skipped':
        return { label: 'Duplicate Skip', background: ts.raw.warningContainer, color: ts.raw.warningContainerText };
      default:
        return { label: humanizeStatus(status), background: neutralTint[0], color: neutralTint[1] };
    }
  };

  const permissionBadge = isGranted
    ? { label: 'Granted', background: ts.raw.statusSuccessContainer, color: ts.raw.statusSuccessText }
    : !isAvailable
      ? { label: isUnsupported ? 'Unsupported' : 'Unavailable', background: ts.bg.card, color: ts.text.onSurfaceVariant }
      : { label: 'Not granted', background: ts.raw.dangerSoft, color: ts.raw.dangerContainerText };

  const permissionIcon = isGranted
    ? { background: successTint[0], color: successTint[1], glyph: <Bell color={successTint[1]} size={18} /> }
    : !isAvailable
      ? { background: ts.bg.card, color: ts.text.onSurfaceVariant, glyph: <BellOff color={ts.text.onSurfaceVariant} size={18} /> }
      : { background: ts.raw.dangerSoft, color: ts.raw.danger, glyph: <BellOff color={ts.raw.danger} size={18} /> };

  const permissionName = isUnsupported ? 'Notification Listener' : 'Android Notification Listener';
  const listenerConnected = Boolean(isAvailable && listenerActive && guard?.connected === true);
  const listenerDisconnected = Boolean(isAvailable && listenerActive && guard !== null && guard.connected === false);

  const permissionSub = isGranted
    ? listenerConnected
      ? 'System-level access granted. Listener connected.'
      : listenerDisconnected
        ? 'Access granted, but Android disconnected the listener. Allow Autostart or re-toggle access.'
        : 'System-level access granted.'
    : isUnsupported
      ? 'Auto-capture is supported on Android only.'
      : !isAvailable
        ? 'Not present in this build. Safely inactive.'
        : 'Notification listener access required.';

  const masterPill = !masterEnabled
    ? { label: 'Paused', background: ts.raw.dangerSoft, color: ts.raw.danger }
    : listenerDisconnected
      ? { label: 'Disconnected', background: ts.raw.warningContainer, color: ts.raw.warningContainerText }
      : listenerConnected
        ? { label: 'Connected', background: ts.raw.statusSuccessContainer, color: ts.raw.statusSuccessText }
        : { label: 'Active', background: ts.raw.statusSuccessContainer, color: ts.raw.statusSuccessText };

  const masterSub = !isAvailable
    ? adapter.platform === 'ios'
      ? 'Available on Android only.'
      : 'Not available in this build.'
    : listenerActive
      ? guard === null
        ? 'Checking background listener status...'
        : guard.connected === false
          ? 'Listener disconnected by Android. Enable Autostart or toggle Notification Access to reconnect.'
          : guard.connected === true
            ? guard.running
              ? 'Listener connected. Background parser active and drafts queue for review.'
              : 'Listener connected. Background parser active; guard service idle.'
            : !guard.running
              ? 'Background service paused. Reopening the app restarts it.'
              : 'Background parser enabled. Drafts queue for review.'
      : masterEnabled
        ? 'Waiting for notification access before drafts can queue.'
        : 'Listener suspended. Notification drafts paused.';

  const batteryRestricted = isAvailable && battery !== null && !battery.exempt;
  // Prototype scenario 10 copy (code.html lines 1216-1218). Shown only from the
  // real PowerManager read, never as a fixture.
  const showStalledBanner = Boolean(isAvailable && masterEnabled && isGranted && batteryRestricted);

  const batteryBadge = !isAvailable
    ? null
    : battery === null
      ? null
      : battery.exempt
        ? { label: 'Unrestricted', background: ts.raw.statusSuccessContainer, color: ts.raw.statusSuccessText }
        : { label: 'Restricted', background: ts.raw.dangerSoft, color: ts.raw.dangerContainerText };

  const batteryIcon = !isAvailable || battery === null
    ? { background: ts.bg.card, color: ts.text.onSurfaceVariant, glyph: <BatteryWarning color={ts.text.onSurfaceVariant} size={18} /> }
    : battery.exempt
      ? { background: successTint[0], color: successTint[1], glyph: <BatteryCharging color={successTint[1]} size={18} /> }
      : { background: ts.raw.dangerSoft, color: ts.raw.danger, glyph: <BatteryWarning color={ts.raw.danger} size={18} /> };

  const batterySub = !isAvailable
    ? ''
    : battery === null
      ? ''
      : battery.exempt
        ? 'Unrestricted. The listener can run in the background.'
        : 'Restricted. Android can pause the listener.';

  const autostartGuide = isAvailable ? getAutostartGuide() : [];

  // Phase 16 M1 device ping copy. Every state names what works without the
  // popup (drafts plus inbox rows), so a refusal never reads as broken setup.
  const deviceBadge =
    devicePing === 'granted'
      ? { label: 'Allowed', background: ts.raw.statusSuccessContainer, color: ts.raw.statusSuccessText }
      : devicePing === 'denied'
        ? { label: 'Blocked', background: ts.raw.dangerSoft, color: ts.raw.dangerContainerText }
        : { label: devicePing === 'unavailable' || devicePing === 'unsupported' ? 'Unavailable' : 'Not asked', background: ts.bg.card, color: ts.text.onSurfaceVariant };

  const deviceIcon =
    devicePing === 'granted'
      ? { background: successTint[0], color: successTint[1], glyph: <Bell color={successTint[1]} size={18} /> }
      : devicePing === 'denied'
        ? { background: ts.raw.dangerSoft, color: ts.raw.danger, glyph: <BellOff color={ts.raw.danger} size={18} /> }
        : { background: ts.bg.card, color: ts.text.onSurfaceVariant, glyph: <BellOff color={ts.text.onSurfaceVariant} size={18} /> };

  const deviceSub =
    devicePing === 'granted'
      ? 'Allowed. New detections pop up on this device as well as the inbox.'
      : devicePing === 'denied'
        ? 'Blocked in Android settings. Drafts and inbox rows still work. Allow popups in settings to see detections outside the app.'
        : devicePing === 'unavailable'
          ? 'The alert permission could not be read. Drafts and inbox rows still work. Retry to check again.'
          : devicePing === 'unsupported'
            ? 'Device popups are not available in this build. Drafts and inbox rows still work.'
            : 'Not asked yet. Allow popups so new detections surface outside the app. Drafts and inbox rows work either way.';

  const toggleMaster = async () => {
    if (!isAvailable) return;
    void Haptics.selectionAsync();
    setToggleError(false);
    const next = !masterEnabled;
    try {
      await updateSetting('auto_capture_enabled', next ? 'true' : 'false');
    } catch {
      setToggleError(true);
      return;
    }
    // Switching on with no OS grant would leave a switch that reads on but can never
    // work. The existing adapter opens the one screen that can grant it, so the user
    // does not have to hunt for a second control.
    if (next && !isGranted) {
      void adapter.openSystemSettings();
    }
  };

  const openSystemSettings = () => {
    void Haptics.selectionAsync();
    void adapter.openSystemSettings();
  };

  const openBatterySettings = () => {
    void Haptics.selectionAsync();
    void adapter.openBatterySettings?.();
  };

  const openAutostartSettings = () => {
    void Haptics.selectionAsync();
    void adapter.openAutostartSettings?.();
  };

  // Phase 16 M1 device ping request. Asks Android 13 plus for the popup
  // grant, then re reads the live state so the card reports the OS answer
  // instead of the tap. A refusal changes nothing else.
  const requestDeviceAlerts = () => {
    void Haptics.selectionAsync();
    void notificationService.requestDeviceAlertPermission().then(() => { void refresh(); });
  };

  // Permanent refusal path. Android stops showing the system prompt after a
  // hard deny, so the only honest control left is the app settings screen.
  const openAppSettings = () => {
    void Haptics.selectionAsync();
    void Linking.openSettings().catch(() => undefined);
  };

  return (
    <SafeAreaView edges={['top']} style={[styles.screen, { backgroundColor: ts.bg.screen }]}>
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.column}>
          <View style={styles.navHeader}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Back to Settings"
              onPress={() => { void Haptics.selectionAsync(); router.back(); }}
              style={[styles.backButton, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}
            >
              <ArrowLeft color={ts.icon.default} size={18} />
            </Pressable>
            <Text
              accessibilityRole="header"
              style={[Typography.headlineMd, { color: ts.text.onSurface }]}
              numberOfLines={1}
            >
              Auto-Capture
            </Text>
            <View style={styles.spacer} />
          </View>

          <View
            accessibilityLabel="Auto-capture privacy information"
            style={[styles.heroCard, { backgroundColor: ts.bg.primary5, borderColor: ts.border.primary20 }]}
          >
            <View style={styles.heroHeader}>
              <View style={[styles.heroIconPill, { backgroundColor: ts.bg.primary }]}>
                <Zap color={ts.text.white} size={18} />
              </View>
              <View style={styles.flex}>
                <Text style={[Typography.bodyBold, { color: ts.text.onSurface }]}>Private & Controlled</Text>
                <Text style={[Typography.micro, { color: ts.text.primary, marginTop: Spacing.s1 }]}>
                  On-Device Transaction Detection
                </Text>
              </View>
            </View>
            <Text style={[Typography.bodyRegular, { color: ts.text.onSurfaceVariant, marginBottom: Spacing.s3 }]}>
              PeachSpend listens for incoming financial push notifications from your installed banking apps to draft expenses in seconds.
            </Text>
            <View style={{ gap: Spacing.s2 }}>
              {[
                { lead: '100% On-Device Parsing:', rest: ' Notification text never leaves this phone.' },
                { lead: 'Mandatory Confirmation:', rest: ' Nothing is logged without your approval.' },
                { lead: 'Instant Kill-Switch:', rest: ' Pause or revoke access at any time.' },
              ].map(item => (
                <View key={item.lead} style={styles.bulletRow}>
                  <Check color={ts.raw.success} size={14} />
                  <Text style={[Typography.labelMd, { color: ts.text.onSurface, flex: 1 }]}>
                    <Text style={Typography.bodyBold}>{item.lead}</Text>
                    {item.rest}
                  </Text>
                </View>
              ))}
            </View>
          </View>

          <View
            accessibilityLabel="Auto-capture master controls"
            style={[styles.card, styles.masterCard, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}
          >
            <View style={styles.masterInfo}>
              <View style={styles.masterTitleRow}>
                <Text style={[Typography.bodyBold, { color: ts.text.onSurface, flexShrink: 1 }]}>Auto-Capture Master</Text>
                {/* One pill for the switch state, matching the pair: Active
                    when the master is on, Paused when it is off. Permission
                    access has its own card below, so no second pill is needed. */}
                <View
                  accessibilityLabel={`Master status: ${masterPill.label}`}
                  style={[
                    styles.pill,
                    { backgroundColor: masterPill.background },
                  ]}
                >
                  <Text style={[Typography.micro, { color: masterPill.color, fontFamily: 'Manrope_700Bold' }]}>
                    {masterPill.label}
                  </Text>
                </View>
              </View>
              <Text style={[Typography.labelMd, { color: ts.text.onSurfaceVariant, marginTop: Spacing.s1 }]}>
                {masterSub}
              </Text>
            </View>
            <Pressable
              accessibilityRole="switch"
              accessibilityLabel="Auto-capture master switch"
              accessibilityHint="Pauses or resumes background notification parsing"
              accessibilityState={{ checked: masterEnabled, disabled: !isAvailable }}
              disabled={!isAvailable}
              onPress={() => { void toggleMaster(); }}
              style={styles.switchHit}
            >
              <View
                style={[
                  styles.switchTrack,
                  {
                    backgroundColor: masterEnabled ? ts.bg.primary : ts.raw.disabledBg,
                    justifyContent: masterEnabled ? 'flex-end' : 'flex-start',
                    opacity: isAvailable ? 1 : 0.5,
                  },
                ]}
              >
                <View style={[styles.switchKnob, { backgroundColor: ts.raw.white }]} />
              </View>
            </Pressable>
          </View>

          {loadError && (
            <View
              accessibilityRole="alert"
              style={[styles.errorBanner, { backgroundColor: ts.bg.error10, borderColor: ts.border.error20 }]}
            >
              <CircleAlert color={ts.icon.error} size={20} />
              <Text style={[Typography.labelMd, { color: ts.text.error, flex: 1 }]}>
                Auto-capture status could not be refreshed. Check device access, then retry.
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Retry auto-capture status"
                onPress={() => { void refresh(); }}
                style={styles.retryHit}
              >
                <Text style={[Typography.labelLg, { color: ts.text.error }]}>Retry</Text>
              </Pressable>
            </View>
          )}

          {toggleError && (
            <View
              accessibilityRole="alert"
              style={[styles.errorBanner, { backgroundColor: ts.bg.error10, borderColor: ts.border.error20 }]}
            >
              <CircleAlert color={ts.icon.error} size={20} />
              <Text style={[Typography.labelMd, { color: ts.text.error, flex: 1 }]}>
                The master switch could not be saved. Try again.
              </Text>
            </View>
          )}

          {listenerDisconnected && (
            <View
              accessibilityRole="alert"
              accessibilityLabel="Notification listener disconnected"
              style={[styles.errorBanner, { backgroundColor: ts.bg.error10, borderColor: ts.border.error20 }]}
            >
              <CircleAlert color={ts.icon.error} size={20} />
              <Text style={[Typography.labelMd, { color: ts.text.error, flex: 1 }]}>
                Notification listener disconnected: Android unbound the listener service. Enable Autostart or re-toggle Notification Access to reconnect.
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open Autostart Settings"
                onPress={openAutostartSettings}
                style={styles.retryHit}
              >
                <Text style={[Typography.labelLg, { color: ts.text.error }]}>Autostart</Text>
              </Pressable>
            </View>
          )}

          {showStalledBanner && (
            <View
              accessibilityRole="alert"
              accessibilityLabel="Background listener stalled"
              style={[styles.errorBanner, { backgroundColor: ts.bg.error10, borderColor: ts.border.error20 }]}
            >
              <CircleAlert color={ts.icon.error} size={20} />
              <Text style={[Typography.labelMd, { color: ts.text.error, flex: 1 }]}>
                Background Listener Stalled: Android battery optimization paused the service. Please disable battery restrictions in system settings.
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open battery settings"
                onPress={openBatterySettings}
                style={styles.retryHit}
              >
                <Text style={[Typography.labelLg, { color: ts.text.error }]}>Open Settings</Text>
              </Pressable>
            </View>
          )}

          <View
            accessibilityLabel="Notification access status"
            style={[styles.card, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}
          >
            {loading && permission === null ? (
              <CardLoadingSkeleton chipSize={34} tail="pill" label="Checking notification access" />
            ) : (
              <>
                <View style={styles.permissionTop}>
                  <View style={styles.permissionLabelGroup}>
                    <View style={[styles.permissionIcon, { backgroundColor: permissionIcon.background }]}>
                      {permissionIcon.glyph}
                    </View>
                    <View style={styles.flex}>
                      <Text style={[Typography.labelBold, { color: ts.text.onSurface }]}>{permissionName}</Text>
                      <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant, marginTop: Spacing.s1 }]}>
                        {permissionSub}
                      </Text>
                    </View>
                  </View>
                  <View
                    accessibilityLabel={`Permission status: ${permissionBadge.label}`}
                    style={[styles.pill, { backgroundColor: permissionBadge.background }]}
                  >
                    <Text style={[Typography.micro, { color: permissionBadge.color, fontFamily: 'Manrope_700Bold' }]}>
                      {permissionBadge.label}
                    </Text>
                  </View>
                </View>
                {isAvailable ? (
                  <PeachButton
                    title={isGranted ? 'Manage in Android Settings' : 'Grant Access in Android Settings'}
                    onPress={openSystemSettings}
                    variant="secondary"
                    size="lg"
                    fullWidth
                    icon={<ExternalLink color={ts.text.primary} size={18} />}
                  />
                ) : (
                  <View style={styles.unavailableRow}>
                    <PauseCircle color={ts.icon.muted} size={18} />
                    <Text style={[Typography.labelMd, { color: ts.text.onSurfaceVariant, flex: 1 }]}>
                      {isUnsupported
                        ? 'Notification listener auto-capture runs on Android only and stays safely inactive here.'
                        : 'This device cannot read financial notifications, so auto-capture stays inactive and nothing is read.'}
                    </Text>
                  </View>
                )}
              </>
            )}
          </View>

          {isAvailable && (
            <View
              accessibilityLabel="Device alert permission status"
              style={[styles.card, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}
            >
              {loading && devicePing === null ? (
                <CardLoadingSkeleton chipSize={34} tail="pill" label="Checking device alerts" />
              ) : (
                <>
                  <View style={styles.permissionTop}>
                    <View style={styles.permissionLabelGroup}>
                      <View style={[styles.permissionIcon, { backgroundColor: deviceIcon.background }]}>
                        {deviceIcon.glyph}
                      </View>
                      <View style={styles.flex}>
                        <Text style={[Typography.labelBold, { color: ts.text.onSurface }]}>Device alerts</Text>
                        <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant, marginTop: Spacing.s1 }]}>
                          {deviceSub}
                        </Text>
                      </View>
                    </View>
                    <View
                      accessibilityLabel={`Device alert status: ${deviceBadge.label}`}
                      style={[styles.pill, { backgroundColor: deviceBadge.background }]}
                    >
                      <Text style={[Typography.micro, { color: deviceBadge.color, fontFamily: 'Manrope_700Bold' }]}>
                        {deviceBadge.label}
                      </Text>
                    </View>
                  </View>
                  {devicePing === 'granted' || devicePing === 'unsupported' ? null : devicePing === 'denied' ? (
                    <PeachButton
                      title="Open Android settings"
                      onPress={openAppSettings}
                      variant="secondary"
                      size="lg"
                      fullWidth
                      icon={<ExternalLink color={ts.text.primary} size={18} />}
                    />
                  ) : devicePing === 'unavailable' ? (
                    <PeachButton
                      title="Retry"
                      onPress={() => { void refresh(); }}
                      variant="secondary"
                      size="lg"
                      fullWidth
                    />
                  ) : (
                    <PeachButton
                      title="Allow device alerts"
                      onPress={requestDeviceAlerts}
                      variant="secondary"
                      size="lg"
                      fullWidth
                      icon={<Bell color={ts.text.primary} size={18} />}
                    />
                  )}
                </>
              )}
            </View>
          )}

          <View
            accessibilityLabel="Battery exemption status"
            style={[styles.card, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}
          >
            {loading && battery === null && isAvailable ? (
              <CardLoadingSkeleton chipSize={34} tail="pill" label="Checking battery exemption" />
            ) : (
              <>
                <View style={styles.permissionTop}>
                  <View style={styles.permissionLabelGroup}>
                    <View style={[styles.permissionIcon, { backgroundColor: batteryIcon.background }]}>
                      {batteryIcon.glyph}
                    </View>
                    <View style={styles.flex}>
                      <Text style={[Typography.labelBold, { color: ts.text.onSurface }]}>Battery Optimization</Text>
                      <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant, marginTop: Spacing.s1 }]}>
                        {isAvailable ? batterySub : 'Battery exemption checks run on Android only.'}
                      </Text>
                    </View>
                  </View>
                  {batteryBadge && (
                    <View
                      accessibilityLabel={`Battery status: ${batteryBadge.label}`}
                      style={[styles.pill, { backgroundColor: batteryBadge.background }]}
                    >
                      <Text style={[Typography.micro, { color: batteryBadge.color, fontFamily: 'Manrope_700Bold' }]}>
                        {batteryBadge.label}
                      </Text>
                    </View>
                  )}
                </View>
                {isAvailable && battery !== null ? (
                  <PeachButton
                    title={battery.exempt ? 'Manage Battery Settings' : 'Remove Battery Restrictions'}
                    onPress={openBatterySettings}
                    variant="secondary"
                    size="lg"
                    fullWidth
                    icon={<ExternalLink color={ts.text.primary} size={18} />}
                  />
                ) : (
                  <View style={styles.unavailableRow}>
                    <PauseCircle color={ts.icon.muted} size={18} />
                    <Text style={[Typography.labelMd, { color: ts.text.onSurfaceVariant, flex: 1 }]}>
                      {isUnsupported
                        ? 'Battery exemption runs on Android only and stays safely inactive here.'
                        : 'This device cannot report battery exemption, so this step stays inactive.'}
                    </Text>
                  </View>
                )}
              </>
            )}
          </View>

          {isAvailable && (
            <>
              <View style={styles.sectionTitleBar}>
                <Text style={[Typography.labelBold, { color: ts.text.onSurface, flex: 1 }]}>Autostart Steps</Text>
                <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]}>
                  {`${autostartGuide.length} brands`}
                </Text>
              </View>

              <View
                accessibilityLabel="Autostart settings shortcut"
                style={[styles.card, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}
              >
                <View style={styles.permissionTop}>
                  <View style={styles.permissionLabelGroup}>
                    <View style={[styles.permissionIcon, { backgroundColor: neutralTint[0] }]}>
                      <Smartphone color={neutralTint[1]} size={18} />
                    </View>
                    <View style={styles.flex}>
                      <Text style={[Typography.labelBold, { color: ts.text.onSurface }]}>Autostart Manager</Text>
                      <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant, marginTop: Spacing.s1 }]}>
                        Allow PeachSpend to restart automatically so Android keeps the listener active in the background.
                      </Text>
                    </View>
                  </View>
                </View>
                <PeachButton
                  title="Open Autostart Settings"
                  onPress={openAutostartSettings}
                  variant="secondary"
                  size="lg"
                  fullWidth
                  icon={<ExternalLink color={ts.text.primary} size={18} />}
                />
              </View>

              <View
                accessibilityLabel="Autostart setup instructions"
                style={[styles.card, styles.listCard, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}
              >
                {autostartGuide.map((entry, index) => (
                  <View
                    key={entry.brand}
                    accessible
                    accessibilityLabel={`${entry.brand}. ${entry.systemPath}`}
                    style={[
                      styles.guideRow,
                      index > 0 && { borderTopWidth: 1, borderTopColor: ts.border.subtle },
                    ]}
                  >
                    <View style={styles.guideHeader}>
                      <View style={[styles.sourceChip, { backgroundColor: neutralTint[0] }]}>
                        <Smartphone color={neutralTint[1]} size={16} />
                      </View>
                      <View style={styles.flex}>
                        <Text style={[Typography.captionBold, { color: ts.text.onSurface }]} numberOfLines={1}>
                          {entry.brand}
                        </Text>
                        <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]} numberOfLines={2}>
                          {entry.systemPath}
                        </Text>
                      </View>
                    </View>
                    <View style={{ gap: Spacing.s1 }}>
                      {entry.steps.map((step, stepIndex) => (
                        <View key={step} style={styles.guideStepRow}>
                          <Text style={[Typography.labelMd, { color: ts.text.onSurfaceVariant }]}>
                            {`${stepIndex + 1}.`}
                          </Text>
                          <Text style={[Typography.labelMd, { color: ts.text.onSurface, flex: 1 }]}>
                            {step}
                          </Text>
                        </View>
                      ))}
                    </View>
                  </View>
                ))}
              </View>
              <Text style={[Typography.micro, styles.fallbackNote, { color: ts.text.onSurfaceVariant }]}>
                Android shows no autostart status to apps, so these steps are instructions only and never a detected state.
              </Text>
            </>
          )}

          {isAvailable && (
            <>
              <View style={styles.sectionTitleBar}>
                <Text style={[Typography.labelBold, { color: ts.text.onSurface, flex: 1 }]}>Supported Sources</Text>
                <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]}>
                  {`${activeSourceCount} Active on device`}
                </Text>
              </View>

              <View style={[styles.card, styles.listCard, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}>
                {loading && permission === null ? (
                  <CardLoadingSkeleton chipSize={36} tail="pill" label="Checking installed sources" />
                ) : sources.length === 0 ? (
                  <View style={styles.emptyState}>
                    <View style={[styles.emptyIcon, { backgroundColor: ts.raw.purple100 }]}>
                      <Search color={ts.icon.primary} size={20} />
                    </View>
                    <Text style={[Typography.labelBold, { color: ts.text.onSurface }]}>No Parsers Installed</Text>
                    <Text style={[Typography.labelMd, styles.emptySub, { color: ts.text.onSurfaceVariant }]}>
                      We could not detect supported banking or card payment applications on this device.
                    </Text>
                  </View>
                ) : (
                  sources.map((source, index) => {
                    const active = source.status === 'active';
                    const tint = active ? successTint : neutralTint;
                    return (
                      <View
                        key={source.id}
                        style={[
                          styles.sourceRow,
                          index > 0 && { borderTopWidth: 1, borderTopColor: ts.border.subtle },
                        ]}
                      >
                        <View style={[styles.sourceChip, { backgroundColor: tint[0] }]}>
                          <Bell color={tint[1]} size={16} />
                        </View>
                        <View style={styles.flex}>
                          <Text style={[Typography.captionBold, { color: ts.text.onSurface }]} numberOfLines={1}>
                            {source.displayName}
                          </Text>
                          <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]} numberOfLines={1}>
                            {active ? 'Notification parser active' : 'Not detected on this device'}
                          </Text>
                        </View>
                        <View
                          accessibilityLabel={`${source.displayName}, ${active ? 'active' : 'not detected'}`}
                          style={[styles.pill, { backgroundColor: active ? ts.raw.statusSuccessContainer : neutralTint[0] }]}
                        >
                          <View style={[styles.statusDot, { backgroundColor: active ? ts.raw.success : neutralTint[1] }]} />
                          <Text style={[Typography.micro, { color: active ? ts.raw.statusSuccessText : neutralTint[1], fontFamily: 'Manrope_700Bold' }]}>
                            {active ? 'Active' : 'Not detected'}
                          </Text>
                        </View>
                      </View>
                    );
                  })
                )}
              </View>
              <Text style={[Typography.micro, styles.fallbackNote, { color: ts.text.onSurfaceVariant }]}>
                Other apps on this device are covered too. Alerts shaped like a bank transaction still draft for review.
              </Text>
            </>
          )}

          <View style={styles.sectionTitleBar}>
            <Text style={[Typography.labelBold, { color: ts.text.onSurface, flex: 1 }]}>Diagnostic Activity</Text>
            <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]}>Last 30 Days</Text>
          </View>

          <View style={[styles.card, styles.listCard, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}>
            {loading && activity === null ? (
              <CardLoadingSkeleton chipSize={32} tail="amountPill" label="Checking recent activity" />
            ) : activity && activity.status === 'ready' ? (
              activity.entries.map((entry, index) => {
                const tag = activityTag(entry.status);
                return (
                  <View
                    key={entry.id}
                    style={[
                      styles.sourceRow,
                      index > 0 && { borderTopWidth: 1, borderTopColor: ts.border.subtle },
                    ]}
                  >
                    <View accessible={false} style={[styles.activityChip, { backgroundColor: ts.raw.purple100 }]}>
                      <Text style={[Typography.labelBold, { color: ts.text.primary }]}>
                        {activityGlyph(entry.status)}
                      </Text>
                    </View>
                    <View style={styles.flex}>
                      <Text style={[Typography.captionBold, { color: ts.text.onSurface }]} numberOfLines={1}>
                        {entry.merchant ?? 'Notification event'}
                      </Text>
                      <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]} numberOfLines={1}>
                        {`${describeSource(entry.source)} • ${formatRelativeDateWithTime(entry.createdAt)}`}
                      </Text>
                    </View>
                    <View style={styles.actRight}>
                      {entry.amount !== null ? (
                        <Text
                          numberOfLines={1}
                          adjustsFontSizeToFit
                          style={[Typography.captionBold, styles.activityAmount, { color: ts.text.onSurface }]}
                        >
                          {formatCurrency(entry.amount, settings.currency)}
                        </Text>
                      ) : null}
                      <View
                        accessibilityLabel={`Outcome: ${tag.label}`}
                        style={[styles.pill, { backgroundColor: tag.background }]}
                      >
                        <Text style={[Typography.micro, { color: tag.color, fontFamily: 'Manrope_700Bold' }]}>
                          {tag.label}
                        </Text>
                      </View>
                    </View>
                  </View>
                );
              })
            ) : (
              <View style={styles.emptyState}>
                <View style={[styles.emptyIcon, { backgroundColor: ts.raw.purple100 }]}>
                  <ClipboardList color={ts.icon.primary} size={20} />
                </View>
                <Text style={[Typography.labelBold, { color: ts.text.onSurface }]}>
                  {activity && activity.status === 'empty' ? 'No Recent Activity' : 'Activity log unavailable'}
                </Text>
                <Text style={[Typography.labelMd, styles.emptySub, { color: ts.text.onSurfaceVariant }]}>
                  {activity === null
                    ? (isUnsupported
                      ? 'Notification parsing runs on Android only. No activity is read here.'
                      : 'This device cannot read financial notifications, so there is no parsed activity to show.')
                    : activity.status === 'empty'
                      ? 'Parsed push notifications from the last 30 days will display here with diagnostic outcomes.'
                      : 'Parsed notification outcomes could not be read. Retry to try again.'}
                </Text>
                {activity && activity.status === 'unavailable' ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Retry loading diagnostic activity"
                    onPress={() => { void refresh(); }}
                    style={styles.retryHit}
                  >
                    <Text style={[Typography.labelLg, { color: ts.text.error }]}>Retry</Text>
                  </Pressable>
                ) : null}
              </View>
            )}
          </View>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: Spacing.s5, paddingBottom: Spacing.s9 },
  column: { width: '100%', maxWidth: MAX_CONTENT_WIDTH, alignSelf: 'center', gap: Spacing.s4 },
  flex: { flex: 1, minWidth: 0 },
  navHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: Spacing.s1 },
  backButton: {
    width: MIN_TOUCH_TARGET,
    height: MIN_TOUCH_TARGET,
    borderRadius: Radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  spacer: { width: MIN_TOUCH_TARGET, height: MIN_TOUCH_TARGET },
  heroCard: { borderRadius: Radii.xl, padding: Spacing.s5, borderWidth: 1 },
  heroHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, marginBottom: Spacing.s2 },
  heroIconPill: { width: 38, height: 38, borderRadius: Radii.sm, alignItems: 'center', justifyContent: 'center' },
  bulletRow: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.s2 },
  card: { borderRadius: Radii.lg, borderWidth: 1, padding: Spacing.s4 },
  masterCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.s3,
  },
  masterInfo: { flex: 1, minWidth: 0 },
  masterTitleRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s2 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.s1,
    paddingHorizontal: Spacing.s2,
    paddingVertical: Spacing.s1,
    borderRadius: Radii.full,
  },
  switchHit: {
    minWidth: MIN_TOUCH_TARGET,
    minHeight: MIN_TOUCH_TARGET,
    alignItems: 'center',
    justifyContent: 'center',
  },
  switchTrack: {
    width: 48,
    height: 28,
    borderRadius: Radii.full,
    padding: 3,
  },
  switchKnob: { width: 22, height: 22, borderRadius: Radii.full },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.s3,
    padding: Spacing.s4,
    borderRadius: Radii.lg,
    borderWidth: 1,
  },
  retryHit: { minHeight: MIN_TOUCH_TARGET, justifyContent: 'center', paddingHorizontal: Spacing.s2 },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, minHeight: MIN_TOUCH_TARGET },
  skeletonStack: { gap: Spacing.s1 },
  permissionTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.s3, marginBottom: Spacing.s3 },
  permissionLabelGroup: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, flex: 1, minWidth: 0 },
  permissionIcon: { width: 34, height: 34, borderRadius: Radii.sm, alignItems: 'center', justifyContent: 'center' },
  unavailableRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s2 },
  sectionTitleBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: Spacing.s1 },
  fallbackNote: { textAlign: 'center', paddingHorizontal: Spacing.s4 },
  listCard: { padding: 0, overflow: 'hidden' },
  sourceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.s3,
    minHeight: 56,
    paddingHorizontal: Spacing.s4,
    paddingVertical: Spacing.s3,
  },
  sourceChip: { width: 36, height: 36, borderRadius: Radii.sm, alignItems: 'center', justifyContent: 'center' },
  activityChip: { width: 32, height: 32, borderRadius: Radii.sm, alignItems: 'center', justifyContent: 'center' },
  activityAmount: { flexShrink: 0 },
  actRight: { flexDirection: 'column', alignItems: 'flex-end', gap: Spacing.s1 },
  statusDot: { width: 5, height: 5, borderRadius: Radii.full },
  guideRow: {
    gap: Spacing.s3,
    minHeight: 56,
    paddingHorizontal: Spacing.s4,
    paddingVertical: Spacing.s3,
  },
  guideHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3 },
  guideStepRow: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.s2 },
  emptyState: { alignItems: 'center', paddingHorizontal: Spacing.s5, paddingVertical: Spacing.s8, gap: Spacing.s2 },
  emptyIcon: {
    width: 44,
    height: 44,
    borderRadius: Radii.md,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: Spacing.s1,
  },
  emptySub: { maxWidth: 280, textAlign: 'center' },
});
