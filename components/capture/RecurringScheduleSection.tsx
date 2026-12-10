import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Repeat } from 'lucide-react-native';
import * as Haptics from 'expo-haptics';

import { Radii, Spacing, Typography } from '../../constants/tokens';
import { computeNextDueDatePreview, normalizeInterval } from '../../data/RecurringDataService';
import type { RecurrenceInterval } from '../../data/RecurringContracts';
import { useThemeStyles } from '../../hooks/useThemeStyles';
import { ScalePressable } from '../ui/ScalePressable';
import { ToggleSwitch } from '../ui/ToggleSwitch';

// Phase 21 M4 (Issue 5). One recurring schedule control, shared by the expense form
// and the income form. The two screens previously each restated a two option
// frequency list, which is why `Daily` and `Custom` were missing from both.
//
// The next-due preview is delegated to the data layer's `computeNextDueDatePreview`,
// the same function the stored `next_due_date` uses, so the date a person reads
// before saving is the date that will be scheduled.

export const RECURRENCE_INTERVALS: readonly { value: RecurrenceInterval; label: string }[] = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'custom', label: 'Custom' },
] as const;

// Index is the value `recurrenceDays` stores: 0 is Sunday, matching Date.getDay and
// the recurring service. The chip order is the calendar week the user reads, Monday
// first, so the display order and the stored values are deliberately different.
const WEEKDAYS: readonly { value: number; short: string; full: string }[] = [
  { value: 1, short: 'Mon', full: 'Monday' },
  { value: 2, short: 'Tue', full: 'Tuesday' },
  { value: 3, short: 'Wed', full: 'Wednesday' },
  { value: 4, short: 'Thu', full: 'Thursday' },
  { value: 5, short: 'Fri', full: 'Friday' },
  { value: 6, short: 'Sat', full: 'Saturday' },
  { value: 0, short: 'Sun', full: 'Sunday' },
] as const;

function formatDays(days: readonly number[]): string {
  const ordered = WEEKDAYS.filter(day => days.includes(day.value)).map(day => day.short);
  if (ordered.length === 0) return '';
  if (ordered.length === 7) return 'Every day';
  if (ordered.length === 5 && [1, 2, 3, 4, 5].every(day => days.includes(day))) return 'Weekdays';
  if (ordered.length === 2 && days.includes(0) && days.includes(6)) return 'Weekends';
  return ordered.join(', ');
}

function scheduleSummary(interval: RecurrenceInterval, days: readonly number[]): string {
  if (interval === 'daily') return 'Every day';
  if (interval === 'weekly') return 'Every week';
  if (interval === 'monthly') return 'Every month';
  return formatDays(days) || 'Choose at least one day';
}

function nextDueLabel(nextDue: number | null, interval: RecurrenceInterval): string {
  if (nextDue === null) {
    return interval === 'custom' ? 'Pick the days it repeats on' : 'Next date unavailable';
  }
  return new Date(nextDue).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

export interface RecurringScheduleSectionProps {
  enabled: boolean;
  onToggle: (next: boolean) => void;
  interval: string;
  onIntervalChange: (next: RecurrenceInterval) => void;
  recurrenceDays: readonly number[];
  onRecurrenceDaysChange: (next: number[]) => void;
  /** The transaction date the schedule anchors to. */
  anchorDate: number;
  /** Copy for the row title. */
  title: string;
  /** Copy for the row subtitle while the schedule is off. */
  idleSubtitle: string;
  /** True once a save attempt found no weekday selected on a custom schedule. */
  showDayError?: boolean;
  /** Accent for the row icon. Defaults to the theme primary. */
  accentColor?: string;
}

export function RecurringScheduleSection({
  enabled,
  onToggle,
  interval,
  onIntervalChange,
  recurrenceDays,
  onRecurrenceDaysChange,
  anchorDate,
  title,
  idleSubtitle,
  showDayError = false,
  accentColor,
}: RecurringScheduleSectionProps) {
  const ts = useThemeStyles();
  const activeInterval = normalizeInterval(interval);
  const accent = accentColor ?? ts.text.primary;
  const summary = scheduleSummary(activeInterval, recurrenceDays);

  const nextDue = useMemo(
    () => computeNextDueDatePreview(activeInterval, anchorDate, [...recurrenceDays]),
    [activeInterval, anchorDate, recurrenceDays],
  );

  const toggleDay = (day: number) => {
    void Haptics.selectionAsync();
    const next = recurrenceDays.includes(day)
      ? recurrenceDays.filter(value => value !== day)
      : [...recurrenceDays, day];
    onRecurrenceDaysChange([...next].sort((a, b) => a - b));
  };

  const dayError = showDayError && activeInterval === 'custom' && recurrenceDays.length === 0;

  return (
    <View style={[styles.card, { backgroundColor: ts.bg.surface, borderColor: ts.border.card }]}>
      <View style={styles.row}>
        <View style={styles.identity}>
          <View style={[styles.icon, { backgroundColor: ts.raw.purple100 }]}>
            <Repeat size={14} color={accent} />
          </View>
          <View style={styles.text}>
            <Text style={[Typography.labelBold, { color: ts.text.onSurface }]}>{title}</Text>
            <Text numberOfLines={1} style={[Typography.micro, { color: ts.text.onSurfaceVariant }]}>
              {enabled ? summary : idleSubtitle}
            </Text>
          </View>
        </View>
        <ToggleSwitch value={enabled} onToggle={() => onToggle(!enabled)} label={title} activeColor={accent} />
      </View>

      {enabled ? (
        <View style={[styles.details, { borderTopColor: ts.border.card }]}>
          <View accessibilityRole="radiogroup" style={styles.intervalRow}>
            {RECURRENCE_INTERVALS.map(option => {
              const selected = activeInterval === option.value;
              return (
                <ScalePressable
                  key={option.value}
                  haptic={false}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  accessibilityLabel={option.label}
                  onPress={() => { void Haptics.selectionAsync(); onIntervalChange(option.value); }}
                  style={[
                    styles.intervalChip,
                    {
                      backgroundColor: selected ? ts.bg.primary : ts.bg.screen,
                      borderColor: selected ? ts.raw.primary : ts.border.card,
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    style={[
                      Typography.micro,
                      styles.intervalLabel,
                      { color: selected ? ts.text.white : ts.text.onSurfaceVariant },
                    ]}
                  >
                    {option.label}
                  </Text>
                </ScalePressable>
              );
            })}
          </View>

          {activeInterval === 'custom' ? (
            <View style={styles.dayGroup}>
              <Text style={[Typography.micro, styles.dayLabel, { color: dayError ? ts.text.error : ts.text.onSurfaceVariant }]}>
                {dayError ? 'Pick at least one day' : 'Repeat on'}
              </Text>
              <View accessibilityRole="radiogroup" style={styles.dayRow}>
                {WEEKDAYS.map(day => {
                  const selected = recurrenceDays.includes(day.value);
                  return (
                    <ScalePressable
                      key={day.value}
                      haptic={false}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: selected }}
                      accessibilityLabel={day.full}
                      onPress={() => toggleDay(day.value)}
                      style={[
                        styles.dayChip,
                        {
                          backgroundColor: selected ? ts.bg.primary : ts.bg.screen,
                          borderColor: dayError ? ts.border.error20 : selected ? ts.raw.primary : ts.border.card,
                        },
                      ]}
                    >
                      <Text style={[Typography.micro, styles.dayChipText, { color: selected ? ts.text.white : ts.text.onSurfaceVariant }]}>
                        {day.short}
                      </Text>
                    </ScalePressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          <View style={[styles.preview, { backgroundColor: ts.bg.screen }]}>
            <Text style={[Typography.micro, { color: ts.text.onSurfaceVariant }]} numberOfLines={1}>
              Next due
            </Text>
            <Text style={[Typography.labelMd, styles.previewValue, { color: ts.text.onSurface }]} numberOfLines={1}>
              {nextDueLabel(nextDue, activeInterval)}
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: Radii.lg, padding: Spacing.s4, gap: Spacing.s3 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.s3 },
  identity: { flexDirection: 'row', alignItems: 'center', gap: Spacing.s3, flex: 1, minWidth: 0 },
  icon: { width: 28, height: 28, borderRadius: 8, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  text: { flex: 1, minWidth: 0 },
  details: { borderTopWidth: 1, paddingTop: Spacing.s3, gap: Spacing.s3 },
  intervalRow: { flexDirection: 'row', gap: Spacing.s2 },
  intervalChip: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    borderRadius: Radii.sm,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: Spacing.s1,
  },
  intervalLabel: { fontFamily: 'Manrope_700Bold' },
  dayGroup: { gap: Spacing.s2 },
  dayLabel: { fontFamily: 'Manrope_600SemiBold' },
  dayRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.s2 },
  dayChip: {
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: Spacing.s2,
    borderRadius: Radii.sm,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayChipText: { fontFamily: 'Manrope_700Bold' },
  preview: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.s2, padding: Spacing.s3, borderRadius: Radii.sm },
  previewValue: { fontFamily: 'Manrope_700Bold', flexShrink: 1, textAlign: 'right' },
});
