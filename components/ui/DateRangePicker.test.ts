import { describe, expect, it, vi } from 'vitest';

// The picker renders native UI, so this suite exercises the pure bounds helper the
// commit action resolves through rather than the rendered sheet. Vitest hoists these
// mocks above the import, and the helper under test imports nothing from the stubbed
// modules.
vi.mock('react-native', () => ({
  AccessibilityInfo: {
    announceForAccessibility: vi.fn(),
    sendAccessibilityEvent: vi.fn(),
    isReduceMotionEnabled: async () => false,
    addEventListener: () => ({ remove: () => undefined }),
  },
  Modal: () => null,
  Pressable: () => null,
  Text: () => null,
  TouchableOpacity: () => null,
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  View: () => null,
}));
vi.mock('lucide-react-native', () => ({ ChevronLeft: () => null, ChevronRight: () => null }));
vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(),
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: 'light' },
  NotificationFeedbackType: { Error: 'error' },
}));
vi.mock('../../hooks/useThemeStyles', () => ({ useThemeStyles: () => ({}) }));
vi.mock('../../hooks/useReduceMotion', () => ({ useReduceMotion: () => false }));

// eslint-disable-next-line import/first
import { eachDayOfInterval } from 'date-fns';
// eslint-disable-next-line import/first
import { customRangeBounds, rangeSeedKey, resolveRangeSeed } from './DateRangePicker';

interface Period { start: number; end: number }

// The comparison every consumer of this component already makes against a resolved
// period, copied unchanged from `app/(tabs)/analytics.tsx:138` and
// `data/InsightDataService.ts:123`. The defect was invisible to the suite because
// nothing pinned what the picker's two Dates mean to that comparison.
function isInsidePeriod(date: number, period: Period): boolean {
  return date >= period.start && date <= period.end;
}

function asPeriod(bounds: { start: Date; end: Date }): Period {
  return { start: bounds.start.getTime(), end: bounds.end.getTime() };
}

function at(year: number, monthIndex: number, day: number, hours = 0, minutes = 0, seconds = 0, ms = 0): Date {
  return new Date(year, monthIndex, day, hours, minutes, seconds, ms);
}

describe('DateRangePicker custom range bounds (DEC-B110)', () => {
  it('covers the whole of a one day range, so the day it names returns its records', () => {
    const day = at(2026, 2, 14);
    const bounds = asPeriod(customRangeBounds(day, day));

    expect(isInsidePeriod(at(2026, 2, 14, 0, 0, 0, 0).getTime(), bounds)).toBe(true);
    expect(isInsidePeriod(at(2026, 2, 14, 9, 30).getTime(), bounds)).toBe(true);
    expect(isInsidePeriod(at(2026, 2, 14, 23, 59, 59, 999).getTime(), bounds)).toBe(true);
    expect(isInsidePeriod(at(2026, 2, 15).getTime(), bounds)).toBe(false);
  });

  it('includes the last day of a multi-day range, where the raw day cell dropped it', () => {
    const bounds = asPeriod(customRangeBounds(at(2026, 2, 1), at(2026, 2, 3)));

    expect(isInsidePeriod(at(2026, 2, 3, 12, 15).getTime(), bounds)).toBe(true);
    expect(isInsidePeriod(at(2026, 2, 4, 0, 0, 0, 0).getTime(), bounds)).toBe(false);
    expect(isInsidePeriod(at(2026, 1, 28, 23, 59).getTime(), bounds)).toBe(false);
  });

  it('keeps both named day boundaries inclusive at the exact boundary instant', () => {
    const bounds = asPeriod(customRangeBounds(at(2026, 2, 1), at(2026, 2, 3)));

    expect(bounds.start).toEqual(at(2026, 2, 1, 0, 0, 0, 0).getTime());
    expect(bounds.end).toEqual(at(2026, 2, 3, 23, 59, 59, 999).getTime());
    expect(isInsidePeriod(bounds.start, bounds)).toBe(true);
    expect(isInsidePeriod(bounds.end, bounds)).toBe(true);
    expect(isInsidePeriod(bounds.end + 1, bounds)).toBe(false);
  });

  it('normalises the seeded prefill, which carries a time of day rather than midnight', () => {
    const opened = at(2026, 2, 14, 14, 37, 12, 345);
    const bounds = asPeriod(customRangeBounds(opened, opened));

    expect(bounds.start).toEqual(at(2026, 2, 14, 0, 0, 0, 0).getTime());
    expect(bounds.end).toEqual(at(2026, 2, 14, 23, 59, 59, 999).getTime());
    expect(isInsidePeriod(at(2026, 2, 14, 8).getTime(), bounds)).toBe(true);
  });

  it('fixes the midnight day cells the month grid actually hands over', () => {
    const cells = eachDayOfInterval({ start: at(2026, 2, 1), end: at(2026, 2, 3) });
    // The grid draws local midnight day cells; passing one straight through was the
    // defect, so this is the assertion a revert of the normalisation fails.
    expect(cells.map(cell => cell.getHours())).toEqual([0, 0, 0]);

    const lastDayRecord = at(2026, 2, 3, 12).getTime();
    const raw: Period = { start: cells[0].getTime(), end: cells[cells.length - 1].getTime() };
    expect(isInsidePeriod(lastDayRecord, raw)).toBe(false);
    expect(isInsidePeriod(lastDayRecord, asPeriod(customRangeBounds(cells[0], cells[cells.length - 1])))).toBe(true);
  });
});

// Phase 21 M2 (Issue 1). The picker used to read its seed once on mount, so reopening
// it kept the previous session's range and the active custom window never reached the
// calendar. `resolveRangeSeed` is the decision the component applies during render.
describe('DateRangePicker re-seed on open (Phase 21 M2)', () => {
  const seedStart = at(2026, 10, 1).getTime();
  const seedEnd = at(2026, 10, 30, 23, 59, 59, 999).getTime();
  const now = at(2026, 11, 10, 9).getTime();

  it('applies the active custom range when the sheet opens', () => {
    const decision = resolveRangeSeed(true, null, new Date(seedStart), new Date(seedEnd), new Date(now));
    expect(decision.apply).toBe(true);
    expect(decision.start?.getTime()).toBe(seedStart);
    expect(decision.end?.getTime()).toBe(seedEnd);
    // The calendar opens on the month of the range, not on today.
    expect(decision.month.getTime()).toBe(seedStart);
    expect(decision.nextSeedKey).toBe(rangeSeedKey(new Date(seedStart), new Date(seedEnd)));
  });

  it('re-seeds when a second open carries a different range', () => {
    const first = resolveRangeSeed(true, null, new Date(seedStart), new Date(seedEnd), new Date(now));
    // While open with the same props nothing is rebuilt, so a user's in-progress picks
    // are not thrown away mid-edit.
    const sameProps = resolveRangeSeed(true, first.nextSeedKey, new Date(seedStart), new Date(seedEnd), new Date(now));
    expect(sameProps.apply).toBe(false);

    const otherStart = at(2026, 9, 5).getTime();
    const otherEnd = at(2026, 9, 9, 23, 59).getTime();
    const changed = resolveRangeSeed(true, first.nextSeedKey, new Date(otherStart), new Date(otherEnd), new Date(now));
    expect(changed.apply).toBe(true);
    expect(changed.start?.getTime()).toBe(otherStart);
    expect(changed.end?.getTime()).toBe(otherEnd);
    expect(changed.month.getTime()).toBe(otherStart);
  });

  it('arms the seed again on close, so reopening with identical props re-seeds', () => {
    const first = resolveRangeSeed(true, null, new Date(seedStart), new Date(seedEnd), new Date(now));
    const closed = resolveRangeSeed(false, first.nextSeedKey, new Date(seedStart), new Date(seedEnd), new Date(now));
    expect(closed.nextSeedKey).toBeNull();
    expect(closed.apply).toBe(false);

    const reopened = resolveRangeSeed(true, closed.nextSeedKey, new Date(seedStart), new Date(seedEnd), new Date(now));
    expect(reopened.apply).toBe(true);
    expect(reopened.start?.getTime()).toBe(seedStart);
  });

  it('falls back to now when the screen has no custom range yet', () => {
    const decision = resolveRangeSeed(true, null, null, null, new Date(now));
    expect(decision.apply).toBe(true);
    expect(decision.start?.getTime()).toBe(now);
    expect(decision.end?.getTime()).toBe(now);
    expect(decision.month.getTime()).toBe(now);
    expect(decision.nextSeedKey).toBe('none|none');
  });

  it('reports a stable key for the same instants', () => {
    expect(rangeSeedKey(new Date(seedStart), new Date(seedEnd)))
      .toBe(rangeSeedKey(new Date(seedStart), new Date(seedEnd)));
    expect(rangeSeedKey(null, null)).toBe('none|none');
    expect(rangeSeedKey(new Date(seedStart), null)).not.toBe(rangeSeedKey(null, null));
  });
});
