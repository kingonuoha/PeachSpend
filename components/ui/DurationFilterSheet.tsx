import React, { useCallback } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated from 'react-native-reanimated';
import { Calendar, Check, X } from 'lucide-react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Radii, Spacing, Typography } from '../../constants/tokens';
import type { InsightTimeframe } from '../../data/InsightContracts';
import type { HomePeriod } from '../../data/HomeContracts';
import { useReduceMotion } from '../../hooks/useReduceMotion';
import { useSheetDragToDismiss } from '../../hooks/useSheetDragToDismiss';
import { useThemeStyles } from '../../hooks/useThemeStyles';

// Phase 21 M2 (Issue 1). One duration selector for Insights and Spending Recap.
//
// Before this component each screen carried its own modal markup with a different
// subset of the eight durations, so the two surfaces could disagree about what the
// product offered. The list, the ordering and the copy live here once.

export interface DurationOption {
  key: InsightTimeframe;
  label: string;
}

// Product ordering: the two recent calendar units first, then the previous unit of
// each, then the open ended and the explicit range.
export const DURATION_OPTIONS: readonly DurationOption[] = [
  { key: 'week', label: 'This Week' },
  { key: 'last_week', label: 'Last Week' },
  { key: 'month', label: 'This Month' },
  { key: 'last_month', label: 'Last Month' },
  { key: 'this_quarter', label: 'This Quarter' },
  { key: 'last_quarter', label: 'Last Quarter' },
  { key: 'all', label: 'All Time' },
  { key: 'custom', label: 'Custom Range' },
] as const;

const DURATION_LABELS: Record<InsightTimeframe, string> = {
  week: 'This Week',
  last_week: 'Last Week',
  month: 'This Month',
  last_month: 'Last Month',
  this_quarter: 'This Quarter',
  last_quarter: 'Last Quarter',
  all: 'All Time',
  custom: 'Custom Range',
};

export function durationLabel(timeframe: InsightTimeframe): string {
  return DURATION_LABELS[timeframe];
}

function quarterLabel(value: number): string {
  const date = new Date(value);
  return `Q${Math.floor(date.getMonth() / 3) + 1} ${date.getFullYear()}`;
}

function monthName(value: number): string {
  return new Date(value).toLocaleDateString(undefined, { month: 'long' });
}

function shortDay(value: number): string {
  return new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function fullDay(value: number): string {
  return new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

// The digest card title, for all eight durations. A quarter names itself because
// "October Digest" would misrepresent a 92 day window, and last week says so
// rather than borrowing the month it happens to sit in.
export function insightDigestTitle(timeframe: InsightTimeframe, period: HomePeriod): string {
  if (timeframe === 'week') return `${monthName(period.start)} Weekly Digest`;
  if (timeframe === 'last_week') return 'Last Week Digest';
  if (timeframe === 'month') return `${monthName(period.start)} Digest`;
  if (timeframe === 'last_month') return 'Last Month Digest';
  if (timeframe === 'this_quarter' || timeframe === 'last_quarter') {
    return `${quarterLabel(period.start)} Digest`;
  }
  if (timeframe === 'all') return 'All-time Digest';
  return 'Custom Range Digest';
}

// A single range line, used under the Insights digest and in the recap header.
export function formatPeriodRange(period: HomePeriod): string {
  return `${shortDay(period.start)} to ${fullDay(period.end)}`;
}

// The recap header's period line. A month or a quarter names the unit; a week and a
// custom range name both ends, because the start date alone is not enough to say
// which seven days or which window the reader is looking at.
export function recapPeriodLabel(timeframe: InsightTimeframe, period: HomePeriod): string {
  if (timeframe === 'month' || timeframe === 'last_month') {
    return new Date(period.start).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  }
  if (timeframe === 'this_quarter' || timeframe === 'last_quarter') {
    return quarterLabel(period.start);
  }
  return formatPeriodRange(period);
}

// The recap hero sentence. It states the real total for the active window, so the
// same headline component can serve every duration without a fallback branch. The
// caller supplies the already formatted amount (or the price-hidden mask), because
// currency formatting lives in `utils/currency` and not in a sheet helper.
export function recapHeadline(timeframe: InsightTimeframe, spentText: string): string {
  if (timeframe === 'week') return `You spent ${spentText} this week.`;
  if (timeframe === 'last_week') return `You spent ${spentText} last week.`;
  if (timeframe === 'month') return `You spent ${spentText} this month.`;
  if (timeframe === 'last_month') return `You spent ${spentText} last month.`;
  if (timeframe === 'this_quarter') return `You spent ${spentText} this quarter.`;
  if (timeframe === 'last_quarter') return `You spent ${spentText} last quarter.`;
  if (timeframe === 'all') return `You spent ${spentText} across your full history.`;
  return `You spent ${spentText} in this range.`;
}

interface DurationFilterSheetProps {
  visible: boolean;
  activeKey: InsightTimeframe;
  onSelect: (timeframe: InsightTimeframe) => void;
  onClose: () => void;
  /** Sheet heading. Defaults to the Insights copy. */
  title?: string;
  /** One line under the heading, stating which surface the choice affects. */
  subtitle?: string;
}

// A bounded, scrollable bottom sheet. Eight 48pt rows plus the header exceed a
// 568pt viewport, so the list scrolls inside a maxHeight rather than pushing the
// sheet header off screen.
const ROW_HEIGHT = 48;
const SHEET_MAX_HEIGHT_RATIO = 0.82;
const SHEET_MAX_HEIGHT = 620;
const EXIT_HOLD_MS = 320;

export function DurationFilterSheet({
  visible,
  activeKey,
  onSelect,
  onClose,
  title = 'Select Timeframe',
  subtitle = 'Choose the duration to analyse',
}: DurationFilterSheetProps) {
  const ts = useThemeStyles();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotion();
  const { height: windowHeight } = useWindowDimensions();

  const [isMounted, setIsMounted] = React.useState(visible);
  const [wasVisible, setWasVisible] = React.useState(visible);

  // Mount on the opening edge so the entry translate can run, and stay mounted
  // through the exit slide so the sheet animates out instead of popping.
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) setIsMounted(true);
  }

  const sheetMaxHeight = Math.min(windowHeight * SHEET_MAX_HEIGHT_RATIO, SHEET_MAX_HEIGHT);

  const { translateY, pan, sheetStyle, backdropStyle } = useSheetDragToDismiss({
    height: sheetMaxHeight,
    visible,
    reduceMotion,
    onDismiss: onClose,
  });

  React.useEffect(() => {
    if (visible || !isMounted) return;
    const alreadyOffScreen = translateY.get() >= sheetMaxHeight;
    const timer = setTimeout(() => setIsMounted(false), reduceMotion || alreadyOffScreen ? 0 : EXIT_HOLD_MS);
    return () => clearTimeout(timer);
  }, [visible, isMounted, reduceMotion, translateY, sheetMaxHeight]);

  const handleSelect = useCallback((timeframe: InsightTimeframe) => {
    void Haptics.selectionAsync();
    onSelect(timeframe);
  }, [onSelect]);

  return (
    <Modal visible={isMounted} transparent animationType="none" onRequestClose={onClose}>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <View style={{ flex: 1, justifyContent: 'flex-end' }} accessibilityViewIsModal>
          <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, backdropStyle, { backgroundColor: ts.bg.overlay }]} />
          <Pressable style={{ flex: 1 }} onPress={onClose} accessibilityRole="button" accessibilityLabel="Dismiss duration selector" />
          <Animated.View
            accessibilityLabel="Duration selector"
            style={[
              sheetStyle,
              {
                width: '100%',
                maxWidth: 640,
                alignSelf: 'center',
                maxHeight: sheetMaxHeight,
                backgroundColor: ts.raw.surface,
                borderTopLeftRadius: Radii.xl,
                borderTopRightRadius: Radii.xl,
                borderTopWidth: 1,
                borderColor: ts.border.card,
                paddingTop: Spacing.s3,
                overflow: 'hidden',
              },
            ]}
          >
            <GestureDetector gesture={pan}>
              <View>
                <View style={styles.handleRow}>
                  <View style={[styles.handle, { backgroundColor: ts.raw.outline }]} />
                </View>
                <View style={[styles.header, { borderBottomColor: ts.border.subtle }]}>
                  <View style={styles.headerText}>
                    <Text accessibilityRole="header" style={[Typography.headlineMd, { color: ts.text.onSurface }]} numberOfLines={1}>
                      {title}
                    </Text>
                    <Text style={[Typography.micro, styles.headerSub, { color: ts.text.onSurfaceVariant }]} numberOfLines={2}>
                      {subtitle}
                    </Text>
                  </View>
                  <Pressable
                    onPress={onClose}
                    accessibilityRole="button"
                    accessibilityLabel="Close duration selector"
                    hitSlop={8}
                    style={[styles.close, { backgroundColor: ts.bg.surfaceContainerHighest, borderColor: ts.border.card }]}
                  >
                    <X size={16} color={ts.icon.muted} />
                  </Pressable>
                </View>
              </View>
            </GestureDetector>

            <ScrollView
              showsVerticalScrollIndicator={false}
              style={{ flexShrink: 1 }}
              contentContainerStyle={[styles.list, { paddingBottom: Math.max(Spacing.s3, insets.bottom) }]}
              accessibilityRole="radiogroup"
            >
              {DURATION_OPTIONS.map(option => {
                const active = option.key === activeKey;
                return (
                  <Pressable
                    key={option.key}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={option.label}
                    onPress={() => handleSelect(option.key)}
                    style={({ pressed }) => [
                      styles.row,
                      active ? { backgroundColor: ts.bg.primary10 } : null,
                      pressed ? { backgroundColor: ts.bg.elevated } : null,
                    ]}
                  >
                    <View style={styles.rowLeft}>
                      <Calendar size={16} color={active ? ts.text.primary : ts.icon.muted} />
                      <Text
                        numberOfLines={1}
                        style={[
                          Typography.labelMd,
                          styles.rowLabel,
                          {
                            color: active ? ts.text.primary : ts.text.onSurface,
                            fontFamily: active ? 'Manrope_700Bold' : 'Manrope_500Medium',
                          },
                        ]}
                      >
                        {option.label}
                      </Text>
                    </View>
                    {active ? <Check size={16} color={ts.text.primary} /> : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </Animated.View>
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  handleRow: { alignItems: 'center', paddingBottom: Spacing.s1 },
  handle: { width: 40, height: 4, borderRadius: Radii.full },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: Spacing.s3,
    paddingHorizontal: Spacing.s5,
    paddingBottom: Spacing.s3,
    borderBottomWidth: 1,
  },
  headerText: { flex: 1, minWidth: 0 },
  headerSub: { marginTop: 2 },
  close: {
    width: 44,
    height: 44,
    borderRadius: Radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  list: { paddingHorizontal: Spacing.s3, paddingTop: Spacing.s3, gap: Spacing.s1 },
  row: {
    minHeight: ROW_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.s2,
    paddingHorizontal: Spacing.s3,
    borderRadius: Radii.sm,
  },
  rowLeft: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, flex: 1, minWidth: 0 },
  rowLabel: { flexShrink: 1 },
});
