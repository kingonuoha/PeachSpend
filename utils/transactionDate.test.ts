import { describe, expect, it } from 'vitest';
import {
  clampTransactionDate, futureTransactionDateCeiling, FUTURE_DATE_TOLERANCE_MS, isFutureTransactionDate,
} from './transactionDate';

// Phase 21, Issue 7. The observed defect was a manual expense saved with a
// transaction date nineteen days in the future after a mis-tap in the picker, so
// the boundary is pinned from both sides rather than only on the happy path.
const NOW = new Date(2026, 11, 9, 22, 43).getTime();

describe('transaction date guard', () => {
  it('accepts a past date and the exact current instant', () => {
    const lastWeek = new Date(2026, 11, 2, 9, 15).getTime();

    expect(isFutureTransactionDate(lastWeek, NOW)).toBe(false);
    expect(clampTransactionDate(lastWeek, NOW)).toBe(lastWeek);
    expect(isFutureTransactionDate(NOW, NOW)).toBe(false);
    expect(clampTransactionDate(NOW, NOW)).toBe(NOW);
  });

  it('keeps a timestamp inside the one minute clock-skew tolerance', () => {
    const slightlyAhead = NOW + 30_000;

    expect(isFutureTransactionDate(slightlyAhead, NOW)).toBe(false);
    expect(clampTransactionDate(slightlyAhead, NOW)).toBe(slightlyAhead);
    expect(futureTransactionDateCeiling(NOW)).toBe(NOW + FUTURE_DATE_TOLERANCE_MS);
  });

  it('pulls a date beyond the tolerance back to now', () => {
    const nineteenDaysAhead = new Date(2026, 11, 28, 22, 43).getTime();

    expect(isFutureTransactionDate(nineteenDaysAhead, NOW)).toBe(true);
    expect(clampTransactionDate(nineteenDaysAhead, NOW)).toBe(NOW);
    // The exact first instant beyond the tolerance is clamped too.
    expect(clampTransactionDate(NOW + FUTURE_DATE_TOLERANCE_MS + 1, NOW)).toBe(NOW);
  });

  it('reports a non-finite value as unusable rather than as the future', () => {
    expect(isFutureTransactionDate(Number.NaN, NOW)).toBe(false);
    expect(clampTransactionDate(Number.NaN, NOW)).toBeNull();
    expect(clampTransactionDate(Number.POSITIVE_INFINITY, NOW)).toBeNull();
    expect(clampTransactionDate(Number.NEGATIVE_INFINITY, NOW)).toBeNull();
  });
});
