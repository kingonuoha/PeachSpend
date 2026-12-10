import { describe, expect, it, vi } from 'vitest';

// The sheet renders native UI and Reanimated. This suite exercises the pure copy and
// period helpers the two screens share, so the native surface is stubbed and the
// helpers under test import nothing from it.
vi.mock('react-native', () => ({
  Modal: () => null,
  Pressable: () => null,
  ScrollView: () => null,
  StyleSheet: { absoluteFill: {}, create: (value: unknown) => value },
  Text: () => null,
  View: () => null,
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock('react-native-gesture-handler', () => ({ GestureDetector: () => null, GestureHandlerRootView: () => null }));
vi.mock('react-native-reanimated', () => ({ __esModule: true, default: { View: () => null } }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('lucide-react-native', () => ({ Calendar: () => null, Check: () => null, X: () => null }));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('../../hooks/useThemeStyles', () => ({ useThemeStyles: () => ({}) }));
vi.mock('../../hooks/useReduceMotion', () => ({ useReduceMotion: () => false }));
vi.mock('../../hooks/useSheetDragToDismiss', () => ({
  useSheetDragToDismiss: () => ({ translateY: { get: () => 0 }, pan: {}, sheetStyle: {}, backdropStyle: {} }),
}));

// eslint-disable-next-line import/first
import {
  DURATION_OPTIONS,
  durationLabel,
  insightDigestTitle,
  recapHeadline,
  recapPeriodLabel,
} from './DurationFilterSheet';
// eslint-disable-next-line import/first
import type { HomePeriod } from '../../data/HomeContracts';

function at(year: number, monthIndex: number, day: number, hours = 0): number {
  return new Date(year, monthIndex, day, hours).getTime();
}

function period(start: number, end: number): HomePeriod {
  return { start, end };
}

// Phase 21 M2 (Issue 1). All eight durations, and the copy each surface renders.
describe('duration presets', () => {
  it('offers exactly the eight durations the product defines, in order', () => {
    expect(DURATION_OPTIONS.map(option => option.key)).toEqual([
      'week',
      'last_week',
      'month',
      'last_month',
      'this_quarter',
      'last_quarter',
      'all',
      'custom',
    ]);
    expect(DURATION_OPTIONS.map(option => option.label)).toEqual([
      'This Week',
      'Last Week',
      'This Month',
      'Last Month',
      'This Quarter',
      'Last Quarter',
      'All Time',
      'Custom Range',
    ]);
  });

  it('labels every key the same way the preset list does', () => {
    for (const option of DURATION_OPTIONS) {
      expect(durationLabel(option.key)).toBe(option.label);
    }
  });
});

describe('insight digest title', () => {
  const december = period(at(2026, 11, 1), at(2026, 11, 31, 23));

  it('names the month for the current window', () => {
    expect(insightDigestTitle('month', december)).toBe('December Digest');
    expect(insightDigestTitle('week', period(at(2026, 11, 8), at(2026, 11, 14, 23)))).toBe('December Weekly Digest');
  });

  it('names the previous unit without borrowing the current month', () => {
    expect(insightDigestTitle('last_week', period(at(2026, 10, 24), at(2026, 10, 30, 23)))).toBe('Last Week Digest');
    expect(insightDigestTitle('last_month', period(at(2026, 10, 1), at(2026, 10, 30, 23)))).toBe('Last Month Digest');
  });

  it('names the quarter and its year for both quarter windows', () => {
    expect(insightDigestTitle('this_quarter', period(at(2026, 9, 1), at(2026, 11, 31, 23)))).toBe('Q4 2026 Digest');
    expect(insightDigestTitle('last_quarter', period(at(2026, 6, 1), at(2026, 8, 30, 23)))).toBe('Q3 2026 Digest');
    // Q1 of a year reports its own year, not the previous one.
    expect(insightDigestTitle('this_quarter', period(at(2027, 0, 1), at(2027, 2, 31, 23)))).toBe('Q1 2027 Digest');
  });

  it('names the open ended and explicit windows', () => {
    expect(insightDigestTitle('all', period(at(2024, 2, 4), at(2026, 11, 9)))).toBe('All-time Digest');
    expect(insightDigestTitle('custom', period(at(2026, 2, 1), at(2026, 2, 20, 23)))).toBe('Custom Range Digest');
  });
});

describe('recap period label', () => {
  it('names a month and a quarter by unit', () => {
    const december = period(at(2026, 11, 1), at(2026, 11, 31, 23));
    expect(recapPeriodLabel('month', december)).toMatch(/December/);
    expect(recapPeriodLabel('month', december)).toMatch(/2026/);
    expect(recapPeriodLabel('this_quarter', december)).toBe('Q4 2026');
    expect(recapPeriodLabel('last_quarter', period(at(2026, 6, 1), at(2026, 8, 30, 23)))).toBe('Q3 2026');
  });

  it('names both ends for a week, an all-time window and a custom range', () => {
    const week = period(at(2026, 11, 8), at(2026, 11, 14, 23));
    expect(recapPeriodLabel('week', week)).toMatch(/ to /);
    expect(recapPeriodLabel('week', week)).toMatch(/Dec/);
    expect(recapPeriodLabel('all', period(at(2024, 2, 4), at(2026, 11, 9)))).toMatch(/ to /);
    expect(recapPeriodLabel('custom', period(at(2026, 2, 1), at(2026, 2, 20, 23)))).toMatch(/ to /);
  });
});

describe('recap hero headline', () => {
  it('describes each window in the tense the window implies', () => {
    expect(recapHeadline('week', 'X')).toBe('You spent X this week.');
    expect(recapHeadline('last_week', 'X')).toBe('You spent X last week.');
    expect(recapHeadline('month', 'X')).toBe('You spent X this month.');
    expect(recapHeadline('last_month', 'X')).toBe('You spent X last month.');
    expect(recapHeadline('this_quarter', 'X')).toBe('You spent X this quarter.');
    expect(recapHeadline('last_quarter', 'X')).toBe('You spent X last quarter.');
    expect(recapHeadline('all', 'X')).toBe('You spent X across your full history.');
    expect(recapHeadline('custom', 'X')).toBe('You spent X in this range.');
  });

  it('accepts the price-hidden mask without changing the sentence shape', () => {
    expect(recapHeadline('month', '••••')).toBe('You spent •••• this month.');
  });
});
