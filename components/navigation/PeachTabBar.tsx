import React, { useEffect, useMemo, useState } from 'react';
import {
  Animated,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { LinearGradient } from 'expo-linear-gradient';
import { Plus } from 'lucide-react-native';
import Svg, { Path } from 'react-native-svg';

import { Colors, DarkTheme, Gradients, LightTheme, Radii, Spacing, Typography } from '../../constants/tokens';
import { Motion } from '../../constants/motion';
import { useReduceMotion } from '../../hooks/useReduceMotion';
import { useThemeStyles } from '../../hooks/useThemeStyles';
import {
  computeTabRowLayout,
  FAB_SIZE,
  TAB_BAR_HEIGHT,
  tabBarOccupiedHeight,
  TAB_TARGET,
} from './tabBarGeometry';

type TabIcon = React.ComponentType<{ size?: number; color?: string }>;
type Tone = 'auto' | 'light' | 'dark';

export interface PeachTabItem {
  key: string;
  label: string;
  icon: TabIcon;
}

export interface PeachTabAction {
  key: string;
  label: string;
  icon: React.ReactNode;
  color: string;
  onPress: () => void;
}

interface PeachTabBarProps {
  tabs: PeachTabItem[];
  activeKey: string;
  onSelect: (key: string) => void;
  onFabPress: () => void;
  fabOpen?: boolean;
  actions?: PeachTabAction[];
  bottomInset?: number;
  tone?: Tone;
}

// Chassis geometry. The exported TAB_BAR_HEIGHT container holds the chassis and is
// the value every screen clears, so it is imported rather than restated.
const BAR_HEIGHT = 80;
const SCOOP_TOP = 16;
const FAB_RADIUS = FAB_SIZE / 2;
const FAB_BOTTOM = 22;
// Clearance kept between the FAB edge and the cradle wall. The cradle is sized off
// the FAB, so the gap is even at the trough and at the widest point, which is what
// makes the scoop read as a cradle around the button instead of a flush cut.
const SCOOP_GAP = 8;
// Explicit stacking inside the overflow-visible container: chassis 0, tabs row 2,
// FAB 3, FAB touch target 4, speed-dial callout 5.
const FAB_Z_INDEX = 3;
const TAB_ICON_SIZE = 22;
// Icon plus label. The label is the third channel beside the tint and the pill, so
// the active tab is never communicated by colour alone.
const TAB_ROW_HEIGHT = TAB_TARGET;
const ACTIVE_PILL_WIDTH = 40;
const ACTIVE_PILL_HEIGHT = 24;
const PRESSED_SCALE = 0.94;
const FAB_PRESSED_SCALE = 0.95;
// Light chassis drop-shadow offset. Without an SVG blur the honest approximation is
// the chassis path copied below at low opacity.
const SHADOW_OFFSET = 8;
const SHADOW_OPACITY = '29';
// Speed-dial callout, anchored above the FAB as a tooltip.
const CALL_OUT_GAP = 8;
const CALL_OUT_TAIL = 8;
const CALL_OUT_ACTION_WIDTH = 60;
const CALL_OUT_ICON = 40;
// Extra transparent height above the bar so the callout lives inside the container
// bounds and is never clipped on Android.
const CALL_OUT_SPACE = 120;
// CSS 160deg gradient as unit points, matching PeachButton.
const GRADIENT_START = { x: 0.33, y: 0 };
const GRADIENT_END = { x: 0.67, y: 1 };
const GRADIENT_LOCATIONS: [number, number, number] = [0, 0.45, 1];
// The dark brand gradient starts almost black, which is what made the top half of
// the FAB vanish into the notch. The disc therefore uses the two bright brand tones
// in dark mode so the whole circle reads, with a halo ring behind it.
const FAB_DARK_GRADIENT = [DarkTheme.primary, DarkTheme.primaryBorder] as const;
const FAB_DARK_LOCATIONS: [number, number] = [0, 1];

// Chassis-relative FAB centre, derived so it stays correct if FAB_BOTTOM moves.
const CHASSIS_TOP = TAB_BAR_HEIGHT - BAR_HEIGHT;
const FAB_CENTER_Y = TAB_BAR_HEIGHT - FAB_BOTTOM - FAB_RADIUS - CHASSIS_TOP;
// Cradle wall: a circle of radius FAB_RADIUS + SCOOP_GAP centred on the FAB.
const CRADLE_RADIUS = FAB_RADIUS + SCOOP_GAP;
const CRADLE_TROUGH = FAB_CENTER_Y + CRADLE_RADIUS;
// Shoulder flare. A circular wall crossing the flat top edge would meet it at a
// steep angle and read as a cut point, so a convex fillet turns the horizontal top
// edge into the cradle wall, tangent to both. Its radius has a hard floor of the
// drop from the top edge to the FAB centre, the smallest fillet that can make that
// turn; SHOULDER_SCALE grows it past the floor for a rounder shoulder.
const SHOULDER_MIN_RADIUS = FAB_CENTER_Y - SCOOP_TOP;
const SHOULDER_SCALE = 2.2;
const FILLET_RADIUS = SHOULDER_MIN_RADIUS * SHOULDER_SCALE;
// The fillet centre is one radius below the top edge and R + r from the FAB centre.
const FILLET_CENTER_X = Math.sqrt(
  (CRADLE_RADIUS + FILLET_RADIUS) ** 2 - (FILLET_RADIUS - SHOULDER_MIN_RADIUS) ** 2,
);
const WALL_SHARE = CRADLE_RADIUS / (CRADLE_RADIUS + FILLET_RADIUS);
const WALL_MEET_X = FILLET_CENTER_X * WALL_SHARE;
const WALL_MEET_Y = FAB_CENTER_Y + (FILLET_RADIUS - SHOULDER_MIN_RADIUS) * WALL_SHARE;
// Ring behind the disc. Only drawn in dark mode, where the notch and the screen
// behind it are both near the disc's own value.
const FAB_HALO_SIZE = FAB_SIZE + 10;
const FAB_HALO_OPACITY = '3D';

// Bar outline: flat top edge, convex shoulder fillet, circular cradle wall to the
// trough, then mirrored. Only the flat run between the shoulders stretches with
// width, so the cradle and the clearance never change with screen size.
function scoopPath(width: number, height: number): string {
  const cx = width / 2;
  const start = Math.min(FILLET_CENTER_X, cx);
  const meet = Math.min(WALL_MEET_X, cx);
  return [
    `M 0 ${SCOOP_TOP}`,
    `L ${cx - start} ${SCOOP_TOP}`,
    `A ${FILLET_RADIUS} ${FILLET_RADIUS} 0 0 1 ${cx - meet} ${WALL_MEET_Y}`,
    `A ${CRADLE_RADIUS} ${CRADLE_RADIUS} 0 0 0 ${cx} ${CRADLE_TROUGH}`,
    `A ${CRADLE_RADIUS} ${CRADLE_RADIUS} 0 0 0 ${cx + meet} ${WALL_MEET_Y}`,
    `A ${FILLET_RADIUS} ${FILLET_RADIUS} 0 0 1 ${cx + start} ${SCOOP_TOP}`,
    `L ${width} ${SCOOP_TOP}`,
    `L ${width} ${height}`,
    `L 0 ${height}`,
    'Z',
  ].join(' ');
}

export function PeachTabBar({
  tabs,
  activeKey,
  onSelect,
  onFabPress,
  fabOpen = false,
  actions,
  bottomInset = 0,
  tone = 'auto',
}: PeachTabBarProps) {
  const ts = useThemeStyles();
  const reduceMotion = useReduceMotion();
  const isDark = tone === 'auto' ? ts.isDark : tone === 'dark';
  const raw = isDark ? DarkTheme : LightTheme;
  const [width, setWidth] = useState(0);

  // Native-driven values. 0 is closed, 1 is open.
  const fabOpenAnim = useState(() => new Animated.Value(0))[0];
  const fabPressAnim = useState(() => new Animated.Value(1))[0];
  const calloutAnim = useState(() => new Animated.Value(0))[0];

  useEffect(() => {
    if (reduceMotion) {
      fabOpenAnim.setValue(fabOpen ? 1 : 0);
      return;
    }
    const animation = Animated.spring(fabOpenAnim, {
      ...Motion.spring.snappy,
      toValue: fabOpen ? 1 : 0,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [fabOpen, reduceMotion, fabOpenAnim]);

  // The callout grows out of the FAB: it rises and scales up on open and eases back
  // down on close, so the toggle never reads as an instant swap.
  useEffect(() => {
    if (reduceMotion) {
      calloutAnim.setValue(fabOpen ? 1 : 0);
      return;
    }
    const animation = Animated.spring(calloutAnim, {
      ...Motion.spring.fab,
      toValue: fabOpen ? 1 : 0,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [fabOpen, reduceMotion, calloutAnim]);

  const height = BAR_HEIGHT + bottomInset;
  const path = useMemo(() => (width > 0 ? scoopPath(width, height) : ''), [width, height]);
  // Scale the five slots to the measured bar width once per layout, not per frame.
  // See tabBarGeometry.ts for the targets and the tests.
  const rowLayout = useMemo(() => computeTabRowLayout(width), [width]);
  const hasActions = !!actions?.length;
  const fabBottom = bottomInset + FAB_BOTTOM;
  const fabGradient = isDark ? FAB_DARK_GRADIENT : Gradients.light;
  const fabLocations = isDark ? FAB_DARK_LOCATIONS : GRADIENT_LOCATIONS;

  // The Plus rotates to an X on open, and the disc dips under the finger.
  const rotate = fabOpenAnim.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '45deg'] });
  const calloutTranslateY = calloutAnim.interpolate({ inputRange: [0, 1], outputRange: [10, 0] });
  const calloutScale = calloutAnim.interpolate({ inputRange: [0, 1], outputRange: [0.92, 1] });

  const pressFabIn = () => {
    if (reduceMotion) {
      fabPressAnim.setValue(FAB_PRESSED_SCALE);
      return;
    }
    Animated.timing(fabPressAnim, {
      ...Motion.timing.press,
      toValue: FAB_PRESSED_SCALE,
      useNativeDriver: true,
    }).start();
  };

  const pressFabOut = () => {
    if (reduceMotion) {
      fabPressAnim.setValue(1);
      return;
    }
    Animated.spring(fabPressAnim, {
      ...Motion.spring.snappy,
      toValue: 1,
      useNativeDriver: true,
    }).start();
  };

  const handleLayout = (event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.width;
    if (next !== width) setWidth(next);
  };

  const renderTab = (tab: PeachTabItem) => {
    const active = tab.key === activeKey;
    const Icon = tab.icon;
    return (
      <Pressable
        key={tab.key}
        accessibilityRole="tab"
        accessibilityLabel={tab.label}
        accessibilityState={{ selected: active }}
        onPress={() => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          onSelect(tab.key);
        }}
        style={({ pressed }) => [
          tabStyles.tab,
          { width: rowLayout.slotWidth },
          pressed && !reduceMotion && tabStyles.pressed,
        ]}
      >
        <View
          style={[
            tabStyles.iconPill,
            active ? { backgroundColor: raw.purple100 } : null,
          ]}
        >
          <Icon size={TAB_ICON_SIZE} color={active ? raw.primary : raw.onSurfaceVariant} />
        </View>
        <Text
          numberOfLines={1}
          style={[
            tabStyles.label,
            {
              color: active ? raw.primary : raw.onSurfaceVariant,
              fontFamily: active ? 'Manrope_700Bold' : 'Manrope_500Medium',
            },
          ]}
        >
          {tab.label}
        </Text>
      </Pressable>
    );
  };

  return (
    <View
      // box-none: only the tab row, the FAB touch target and the callout take
      // touches. The bar's empty surface and the clearance above it pass taps
      // through, so the scrim behind can still dismiss the menu.
      pointerEvents="box-none"
      style={[tabStyles.container, { height: tabBarOccupiedHeight(bottomInset) + CALL_OUT_SPACE }]}
      onLayout={handleLayout}
    >
      {width > 0 ? (
        <View style={[tabStyles.chassis, { height }]} pointerEvents="none">
          {!isDark ? (
            <Svg width={width} height={height + SHADOW_OFFSET} style={tabStyles.shadowLayer}>
              <Path
                d={path}
                fill={`${LightTheme.primary}${SHADOW_OPACITY}`}
                transform={`translate(0, ${SHADOW_OFFSET})`}
              />
            </Svg>
          ) : null}
          {/*
            Tone only, no outline. The dark 1px stroke that used to run around the
            notch read as a seam across the bar and contradicted the tonal-shift
            rule, so the chassis is one flat surface fill and its separation from
            the screen comes from the different surface value plus the FAB halo.
          */}
          <Svg width={width} height={height} style={StyleSheet.absoluteFill}>
            <Path d={path} fill={raw.surface} />
          </Svg>
        </View>
      ) : null}

      {/*
        Five slots in one row: two tabs, the cradle slot, two tabs. The cradle slot
        is an empty flex spacer, so no tab can ever sit under the notch, and the
        four tab slots are equal by construction.
      */}
      <View
        style={[
          tabStyles.tabsRow,
          {
            bottom: bottomInset + Math.max(0, (BAR_HEIGHT - SCOOP_TOP - TAB_ROW_HEIGHT) / 2),
            paddingHorizontal: rowLayout.gutter,
          },
        ]}
      >
        <View style={tabStyles.wing}>{tabs.slice(0, 2).map(renderTab)}</View>
        <View style={{ width: rowLayout.fabSlotWidth }} pointerEvents="none" />
        <View style={tabStyles.wing}>{tabs.slice(2, 4).map(renderTab)}</View>
      </View>

      {/*
        Speed-dial callout. Centred on the FAB and anchored a fixed clearance above
        it, with a downward tail, so it reads as a tooltip rising out of the button
        rather than a column pinned to the screen edge.
      */}
      {hasActions ? (
        <Animated.View
          pointerEvents={fabOpen ? 'auto' : 'none'}
          style={[
            tabStyles.calloutSlot,
            { bottom: fabBottom + FAB_SIZE + CALL_OUT_GAP },
            {
              opacity: calloutAnim,
              transform: [{ translateY: calloutTranslateY }, { scale: calloutScale }],
            },
          ]}
        >
          <View
            style={[
              tabStyles.calloutCard,
              { backgroundColor: raw.surfaceContainerHigh, borderColor: raw.outline },
            ]}
          >
            {actions?.map((action) => (
              <Pressable
                key={action.key}
                accessibilityRole="button"
                accessibilityLabel={action.label}
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  action.onPress();
                }}
                style={({ pressed }) => [
                  tabStyles.calloutAction,
                  pressed && !reduceMotion && tabStyles.actionPressed,
                ]}
              >
                <View style={[tabStyles.calloutIcon, { backgroundColor: action.color }]}>
                  {action.icon}
                </View>
                <Text
                  style={[Typography.labelMd, tabStyles.calloutLabel, { color: raw.onSurface }]}
                  numberOfLines={1}
                >
                  {action.label}
                </Text>
              </Pressable>
            ))}
          </View>
          <View style={[tabStyles.calloutTail, { borderTopColor: raw.surfaceContainerHigh }]} />
        </Animated.View>
      ) : null}

      {/*
        The FAB is split into a painted layer and a touch layer: a single
        absolutely-positioned Pressable carrying an Android `elevation` plus a
        transform and a style function never painted on device, so the visible disc
        is a plain (animated) View centred by a full-width slot, and touch lives on
        a separate transparent target.
      */}
      <View pointerEvents="none" style={[tabStyles.fabSlot, { bottom: fabBottom }]}>
        <Animated.View
          style={[
            tabStyles.fabStack,
            {
              // Dark mode gets a halo ring so the disc never blends into the notch.
              backgroundColor: isDark ? `${raw.primaryBorder}${FAB_HALO_OPACITY}` : 'transparent',
              transform: [{ rotate }, { scale: fabPressAnim }],
            },
          ]}
        >
          <View
            style={[
              tabStyles.fabCircle,
              {
                borderColor: isDark ? raw.primaryBorder : Colors.white,
                backgroundColor: raw.primary,
              },
            ]}
          >
            <LinearGradient
              pointerEvents="none"
              colors={fabGradient}
              locations={fabLocations}
              start={GRADIENT_START}
              end={GRADIENT_END}
              style={tabStyles.fabGradient}
            />
            <Plus size={24} color={Colors.white} strokeWidth={2.6} />
          </View>
        </Animated.View>
      </View>

      {/* Transparent 56pt hit target over the disc. */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Log transaction"
        accessibilityState={{ expanded: fabOpen }}
        onPress={() => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          onFabPress();
        }}
        onPressIn={pressFabIn}
        onPressOut={pressFabOut}
        style={[tabStyles.fabHit, { bottom: fabBottom }]}
      />
    </View>
  );
}

const tabStyles = StyleSheet.create({
  container: {
    width: '100%',
    overflow: 'visible',
  },
  chassis: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    overflow: 'visible',
    zIndex: 0,
  },
  shadowLayer: {
    position: 'absolute',
    left: 0,
    top: 0,
  },
  tabsRow: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: TAB_ROW_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    zIndex: 2,
  },
  wing: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  tab: {
    height: TAB_TARGET,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: {
    transform: [{ scale: PRESSED_SCALE }],
  },
  // Active indicator. A tonal pill behind the icon, so the state has a shape as
  // well as a tint.
  iconPill: {
    width: ACTIVE_PILL_WIDTH,
    height: ACTIVE_PILL_HEIGHT,
    borderRadius: Radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    ...Typography.micro,
    marginTop: 1,
    maxWidth: '100%',
  },
  calloutSlot: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 5,
  },
  calloutCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.s3,
    padding: Spacing.s3,
    borderRadius: Radii.lg,
    borderWidth: 1,
  },
  calloutAction: {
    width: CALL_OUT_ACTION_WIDTH,
    alignItems: 'center',
    gap: Spacing.s1,
  },
  calloutIcon: {
    width: CALL_OUT_ICON,
    height: CALL_OUT_ICON,
    borderRadius: Radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  calloutLabel: {
    textAlign: 'center',
  },
  calloutTail: {
    width: 0,
    height: 0,
    borderLeftWidth: CALL_OUT_TAIL,
    borderRightWidth: CALL_OUT_TAIL,
    borderTopWidth: CALL_OUT_TAIL,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
  },
  // Full-width transparent slot that centers the FAB without reading the measured
  // bar width.
  fabSlot: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: FAB_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: FAB_Z_INDEX,
  },
  // Centres the halo behind the disc. Sized slightly larger than the disc so the
  // ring is even all the way round.
  fabStack: {
    width: FAB_HALO_SIZE,
    height: FAB_HALO_SIZE,
    borderRadius: FAB_HALO_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // The painted disc: a plain (animated) View with a rim, no elevation, no style
  // function, so it cannot be dropped the way the previous Pressable was.
  fabCircle: {
    width: FAB_SIZE,
    height: FAB_SIZE,
    borderRadius: FAB_RADIUS,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  // Decorative gradient overlay under the icon.
  fabGradient: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: FAB_RADIUS,
  },
  fabHit: {
    position: 'absolute',
    left: '50%',
    marginLeft: -FAB_RADIUS,
    width: FAB_SIZE,
    height: FAB_SIZE,
    zIndex: FAB_Z_INDEX + 1,
  },
  actionPressed: {
    transform: [{ scale: FAB_PRESSED_SCALE }],
  },
});
