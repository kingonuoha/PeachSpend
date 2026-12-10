import React, { useCallback, useEffect, useState } from 'react';
import {
  View,
  Text,
  Image,
  StyleSheet,
  useWindowDimensions,
  type LayoutChangeEvent,
  type TextLayoutEvent,
} from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withTiming,
  withDelay,
} from 'react-native-reanimated';

import { Motion } from '../../constants/motion';
import { Colors, LightTheme, Spacing } from '../../constants/tokens';

const LOGO_SIZE = 150;
const GHOST_LOGO_RATIO = 1.4;
const CIRCLE_START_SIZE = 120;

// Horizontal gutter between the wordmark block and the window edge, taken from
// the spacing token scale.
const TEXT_BLOCK_GUTTER = Spacing.s6;

// The wordmark and the tagline are brand lockup text, so the OS text scale is
// capped. 1.2 is the largest cap that keeps the title inside the block at the
// narrowest supported window.
const TEXT_BLOCK_MAX_FONT_SCALE = 1.2;

// Splash timeline. The wordmark settles first, the accent circle then covers the
// viewport, and the lockup fades in over it before the splash hands off.
const LOGO_DELAY_MS = 0;
const CIRCLE_DELAY_MS = 600;
const TEXT_DELAY_MS = 1600;
const HANDOFF_MS = 2400;

// The splash surface is one fixed brand purple in light, dark, and across every
// theme pack, so it reads a locked light-theme token rather than a fresh literal.
const SPLASH_BRAND_PURPLE = LightTheme.primaryContainer;
const SPLASH_ON_BRAND = Colors.onPrimary;
// The accent circle carries the brand primary, the darker of the two shades.
// Because it covers the viewport as it scales it is the settled surface, so it is
// the fill the tagline contrast is measured against.
const SPLASH_ACCENT_CIRCLE = LightTheme.primary;

// The block's top edge is pinned at the y a one line tagline occupies, so a
// wrapped second line grows downward into empty space instead of upward into the
// mark above it. That y is derived from the block's measured height at the running
// OS text scale; this constant is only the pre-measurement fallback.
const TEXT_BLOCK_DESIGN_HEIGHT = 66;

interface AnimatedSplashScreenProps {
  onFinish: () => void;
}

export default function AnimatedSplashScreen({ onFinish }: AnimatedSplashScreenProps) {
  // Phase 21 M6 (Issue 10). Dimensions are read per render instead of at module
  // load, so a rotated launch or a resized window measures what it actually shows.
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  // The block width is derived from the window, never from the text measurement, so
  // the layout cannot drift when the custom fonts load after the first paint or when
  // the platform measures letter spaced text differently from the way it paints it.
  const textBlockWidth = Math.max(0, windowWidth - TEXT_BLOCK_GUTTER * 2);
  const ghostLogoSize = windowHeight * GHOST_LOGO_RATIO;

  // The block's rendered height and the tagline's own line metrics are measured so
  // its one line height can be recovered at any OS text scale: any wrapped extra
  // lines are subtracted from the block height.
  const [blockHeight, setBlockHeight] = useState(0);
  const [taglineLineHeight, setTaglineLineHeight] = useState(0);
  const [taglineLineCount, setTaglineLineCount] = useState(1);

  const handleBlockLayout = useCallback((event: LayoutChangeEvent) => {
    setBlockHeight(event.nativeEvent.layout.height);
  }, []);

  const handleTaglineLayout = useCallback((event: TextLayoutEvent) => {
    const lines = event.nativeEvent.lines;
    if (lines.length > 0) {
      setTaglineLineHeight(lines[0].height);
      setTaglineLineCount(lines.length);
    }
  }, []);

  const wrappedExtraHeight =
    taglineLineCount > 1 ? (taglineLineCount - 1) * taglineLineHeight : 0;
  const oneLineBlockHeight =
    blockHeight > 0 ? blockHeight - wrappedExtraHeight : TEXT_BLOCK_DESIGN_HEIGHT;
  // bottom: windowHeight * 0.32 places the block's bottom at 0.68 of the window;
  // pinning the top there for a one line block reproduces that position exactly and
  // extends downward once the tagline wraps.
  const textBlockTop = windowHeight * 0.68 - oneLineBlockHeight;

  const logoScale = useSharedValue(0);
  const logoTranslateY = useSharedValue(50);
  const circleScale = useSharedValue(0);
  const circleOpacity = useSharedValue(0);
  const textOpacity = useSharedValue(0);
  const textTranslateY = useSharedValue(20);

  useEffect(() => {
    logoScale.value = withDelay(LOGO_DELAY_MS, withSpring(1, Motion.spring.gentle));
    logoTranslateY.value = withDelay(LOGO_DELAY_MS, withSpring(0, Motion.spring.gentle));

    circleScale.value = withDelay(
      CIRCLE_DELAY_MS,
      withTiming(30, { duration: Motion.duration.splashExpand, easing: Motion.easing.enter }),
    );
    circleOpacity.value = withDelay(
      CIRCLE_DELAY_MS,
      withTiming(1, { duration: Motion.duration.splash, easing: Motion.easing.enter }),
    );

    textOpacity.value = withDelay(
      TEXT_DELAY_MS,
      withTiming(1, { duration: Motion.duration.splash, easing: Motion.easing.enter }),
    );
    textTranslateY.value = withDelay(
      TEXT_DELAY_MS,
      withTiming(0, { duration: Motion.duration.splash, easing: Motion.easing.enter }),
    );

    // Handoff runs on the JS thread already, so it calls the callback directly.
    // There is no worklet boundary to cross here.
    const timer = setTimeout(() => {
      onFinish();
    }, HANDOFF_MS);

    return () => clearTimeout(timer);
  }, [logoScale, logoTranslateY, circleScale, circleOpacity, textOpacity, textTranslateY, onFinish]);

  const logoAnimatedStyle = useAnimatedStyle(() => ({
    transform: [
      { scale: logoScale.value },
      { translateY: logoTranslateY.value },
    ],
  }));

  const circleAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: circleScale.value }],
    opacity: circleOpacity.value,
  }));

  const textAnimatedStyle = useAnimatedStyle(() => ({
    opacity: textOpacity.value,
    transform: [{ translateY: textTranslateY.value }],
  }));

  return (
    <View style={styles.container}>
      <View style={styles.background} />

      <Animated.View
        style={[
          styles.circle,
          {
            left: windowWidth / 2 - CIRCLE_START_SIZE / 2,
            top: windowHeight / 2 - CIRCLE_START_SIZE / 2,
          },
          circleAnimatedStyle,
        ]}
      />

      <Image
        source={require('../../assets/images/splash-logo-full.png')}
        style={[
          styles.ghostLogo,
          {
            width: ghostLogoSize,
            height: ghostLogoSize,
            top: -ghostLogoSize * 0.15,
            left: -ghostLogoSize * 0.15,
          },
        ]}
        tintColor={SPLASH_ON_BRAND}
        resizeMode="contain"
      />

      <Animated.Image
        source={require('../../assets/images/splash-logo-full.png')}
        style={[styles.logo, logoAnimatedStyle]}
        tintColor={SPLASH_ON_BRAND}
        resizeMode="contain"
      />

      <Animated.View
        style={[styles.textContainer, { width: textBlockWidth, top: textBlockTop }, textAnimatedStyle]}
        onLayout={handleBlockLayout}
      >
        {/*
          Both lines are explicitly full width. Without that, Android measured the
          lockup at a narrow intrinsic box and clipped it ("PeachSp", "PEACH OF MIND
          FOR YOUR"). The title is one unbreakable word, so it also shrinks to fit
          rather than ellipsizing; the tagline is allowed to wrap so the tracking is
          never traded away.
        */}
        <Text
          style={styles.title}
          maxFontSizeMultiplier={TEXT_BLOCK_MAX_FONT_SCALE}
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.6}
        >
          PeachSpend
        </Text>
        <Text
          style={styles.subtitle}
          maxFontSizeMultiplier={TEXT_BLOCK_MAX_FONT_SCALE}
          onTextLayout={handleTaglineLayout}
        >
          Peach of mind for your spendings
        </Text>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    ...StyleSheet.absoluteFill,
    backgroundColor: SPLASH_BRAND_PURPLE,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 100,
  },
  background: {
    ...StyleSheet.absoluteFill,
    backgroundColor: SPLASH_BRAND_PURPLE,
  },
  circle: {
    position: 'absolute',
    width: CIRCLE_START_SIZE,
    height: CIRCLE_START_SIZE,
    borderRadius: CIRCLE_START_SIZE / 2,
    backgroundColor: SPLASH_ACCENT_CIRCLE,
  },
  logo: {
    width: LOGO_SIZE,
    height: LOGO_SIZE,
    zIndex: 10,
  },
  ghostLogo: {
    position: 'absolute',
    opacity: 0.12,
  },
  textContainer: {
    position: 'absolute',
    // Explicit left edge plus the window derived width centres the block by
    // geometry rather than by the parent centring a shrink wrapped measurement.
    left: TEXT_BLOCK_GUTTER,
    alignItems: 'center',
  },
  title: {
    width: '100%',
    fontFamily: 'NotoSerif_700Bold',
    fontSize: 32,
    color: SPLASH_ON_BRAND,
    letterSpacing: -0.5,
    textAlign: 'center',
    includeFontPadding: false,
  },
  subtitle: {
    width: '100%',
    fontFamily: 'Manrope_400Regular',
    fontSize: 13,
    color: SPLASH_ON_BRAND,
    marginTop: 4,
    // Balanced tracking: the full tagline fits one line at every supported width
    // and still wraps cleanly instead of clipping if the OS text scale is raised.
    letterSpacing: 2,
    textTransform: 'uppercase',
    textAlign: 'center',
    includeFontPadding: false,
  },
});
