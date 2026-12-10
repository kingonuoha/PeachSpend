import { describe, expect, it, vi } from 'vitest';
import type { Expense, Income } from '../types/database';
import type { HomePeriod } from './HomeContracts';
import type { SpendingRecapDataSource } from './RecapContracts';
import {
  buildRecapAffirmation, buildRecapHighlight, buildRecapSeries, RecapDataService, resolveRecapPeriod,
} from './RecapDataService';

const expense = (id: string, amount: number, date: number, category = 'dining', currency = 'CAD'): Expense => ({
  id, merchant: id, amount, currency, category, scanned: 0, date, created_at: date,
});

const income = (amount: number, date: number, currency = 'CAD'): Income => ({
  id: `income-${date}`, source: 'Employer', amount, currency, category: 'salary', date, created_at: date,
});

function source(expenses: Expense[], incomes: Income[] = [], settings: Record<string, string> = {}, streak = 0): SpendingRecapDataSource {
  return {
    getExpenses: vi.fn(async () => expenses),
    getIncomesForPeriod: vi.fn(async (start: number, end: number) => incomes.filter(item => item.date >= start && item.date <= end)),
    getSetting: vi.fn(async key => settings[key] ?? null),
    getStreak: vi.fn(async () => streak),
  };
}

describe('recap period and copy primitives', () => {
  it('resolves the legacy weekly and monthly aliases to real calendar windows', () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    // weekly is the calendar week that contains now, Monday through Sunday, not a
    // trailing seven days: the same boundary Insights and chat answers use.
    expect(resolveRecapPeriod('weekly', now)).toEqual({
      start: new Date(2026, 8, 14).getTime(),
      end: new Date(2026, 8, 20, 23, 59, 59, 999).getTime(),
    });
    expect(resolveRecapPeriod('monthly', now)).toEqual({ start: new Date(2026, 8, 1).getTime(), end: new Date(2026, 8, 30, 23, 59, 59, 999).getTime() });
  });

  it('resolves every one of the eight durations, including year rollover', () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    expect(resolveRecapPeriod({ timeframe: 'week' }, now)).toEqual(resolveRecapPeriod('weekly', now));
    expect(resolveRecapPeriod({ timeframe: 'last_week' }, now)).toEqual({
      start: new Date(2026, 8, 7).getTime(),
      end: new Date(2026, 8, 13, 23, 59, 59, 999).getTime(),
    });
    expect(resolveRecapPeriod({ timeframe: 'month' }, now)).toEqual(resolveRecapPeriod('monthly', now));
    expect(resolveRecapPeriod({ timeframe: 'last_month' }, now)).toEqual({
      start: new Date(2026, 7, 1).getTime(),
      end: new Date(2026, 7, 31, 23, 59, 59, 999).getTime(),
    });
    expect(resolveRecapPeriod({ timeframe: 'this_quarter' }, now)).toEqual({
      start: new Date(2026, 6, 1).getTime(),
      end: new Date(2026, 8, 30, 23, 59, 59, 999).getTime(),
    });
    expect(resolveRecapPeriod({ timeframe: 'last_quarter' }, now)).toEqual({
      start: new Date(2026, 3, 1).getTime(),
      end: new Date(2026, 5, 30, 23, 59, 59, 999).getTime(),
    });
    expect(resolveRecapPeriod({ timeframe: 'all' }, now, new Date(2026, 2, 3, 8, 30).getTime())).toEqual({
      start: new Date(2026, 2, 3).getTime(),
      end: now,
    });
    expect(resolveRecapPeriod({
      timeframe: 'custom',
      customStart: new Date(2026, 2, 3).getTime(),
      customEnd: new Date(2026, 3, 9, 23, 59, 59, 999).getTime(),
    }, now)).toEqual({
      start: new Date(2026, 2, 3).getTime(),
      end: new Date(2026, 3, 9, 23, 59, 59, 999).getTime(),
    });

    // January minus one month is December of the previous year, and Q1 minus one
    // quarter is Q4 of the previous year.
    const january = new Date(2026, 0, 15, 12).getTime();
    expect(resolveRecapPeriod({ timeframe: 'last_month' }, january)).toEqual({
      start: new Date(2025, 11, 1).getTime(),
      end: new Date(2025, 11, 31, 23, 59, 59, 999).getTime(),
    });
    expect(resolveRecapPeriod({ timeframe: 'last_quarter' }, january)).toEqual({
      start: new Date(2025, 9, 1).getTime(),
      end: new Date(2025, 11, 31, 23, 59, 59, 999).getTime(),
    });
  });

  it('anchors the all timeframe on the earliest transaction day', () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const earliest = new Date(2026, 1, 23, 18, 40).getTime();
    // Local midnight of the first real record through now, so the window covers the
    // whole history the headline claims rather than only the current month.
    expect(resolveRecapPeriod({ timeframe: 'all' }, now, earliest)).toEqual({
      start: new Date(2026, 1, 23).getTime(),
      end: now,
    });
  });

  it('falls back to the current calendar month when all has no earliest expense', () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const currentMonth = { start: new Date(2026, 8, 1).getTime(), end: now };
    expect(resolveRecapPeriod({ timeframe: 'all' }, now)).toEqual(currentMonth);
    // A non-finite anchor cannot form a boundary, so it degrades to the same window
    // instead of producing an unusable period.
    expect(resolveRecapPeriod({ timeframe: 'all' }, now, Number.NaN)).toEqual(currentMonth);
  });

  it('keeps comparative copy neutral, with no failure or guilt statement', () => {
    const highlight = buildRecapHighlight(1000, 500);
    expect(highlight.direction).toBe('up');
    expect(highlight.text.toLowerCase()).not.toContain('over');
    expect(highlight.text.toLowerCase()).not.toContain('fail');
    expect(buildRecapHighlight(0, 0).direction).toBe('no_previous_data');
  });

  it('always resolves an affirming close value', () => {
    expect(buildRecapAffirmation(4, 100, 'CAD', 3)).toEqual({ kind: 'streak_days', value: 4 });
    expect(buildRecapAffirmation(0, 100, 'CAD', 3)).toEqual({ kind: 'income_logged', value: 100, currency: 'CAD' });
    expect(buildRecapAffirmation(0, 0, 'CAD', 3)).toEqual({ kind: 'transactions_tracked', value: 3 });
  });
});

describe('recap series (D7 supporting chart)', () => {
  const week: HomePeriod = { start: new Date(2026, 8, 14).getTime(), end: new Date(2026, 8, 20, 23, 59, 59, 999).getTime() };
  const month: HomePeriod = { start: new Date(2026, 8, 1).getTime(), end: new Date(2026, 8, 30, 23, 59, 59, 999).getTime() };

  it('builds seven real day buckets for a weekly recap and marks the true peak', () => {
    const series = buildRecapSeries('weekly', week, [
      expense('mon', 20, new Date(2026, 8, 14, 12).getTime()),
      expense('wed', 10, new Date(2026, 8, 16, 12).getTime()),
      expense('fri', 50, new Date(2026, 8, 18, 12).getTime()),
    ], 'CAD', null);

    expect(series.map(point => point.label)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(series.map(point => point.value)).toEqual([20, 0, 10, 0, 50, 0, 0]);
    expect(series.find(point => point.isPeak)?.label).toBe('Fri');
    expect(series.filter(point => point.isPeak)).toHaveLength(1);
  });

  it('builds bounded week-of-month buckets for a monthly recap', () => {
    const series = buildRecapSeries('monthly', month, [
      expense('w1', 10, new Date(2026, 8, 3, 12).getTime()),
      expense('w3', 40, new Date(2026, 8, 17, 12).getTime()),
    ], 'CAD', null);

    expect(series.map(point => point.label)).toEqual(['W1', 'W2', 'W3', 'W4', 'W5']);
    expect(series.find(point => point.isPeak)?.label).toBe('W3');
  });

  it('returns an empty series for no spend or a single populated bucket instead of fake zero bars', () => {
    expect(buildRecapSeries('weekly', week, [], 'CAD', null)).toEqual([]);
    expect(buildRecapSeries('weekly', week, [expense('solo', 20, new Date(2026, 8, 14, 12).getTime())], 'CAD', null)).toEqual([]);
  });

  it('keeps seven day buckets for last week and hides the chart on a single populated day', () => {
    const lastWeek: HomePeriod = { start: new Date(2026, 8, 7).getTime(), end: new Date(2026, 8, 13, 23, 59, 59, 999).getTime() };
    const series = buildRecapSeries({ timeframe: 'last_week' }, lastWeek, [
      expense('mon', 10, new Date(2026, 8, 7, 12).getTime()),
      expense('sun', 30, new Date(2026, 8, 13, 12).getTime()),
    ], 'CAD', null);

    expect(series.map(point => point.label)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(series.map(point => point.value)).toEqual([10, 0, 0, 0, 0, 0, 30]);
    expect(series.find(point => point.isPeak)?.label).toBe('Sun');

    expect(buildRecapSeries({ timeframe: 'last_week' }, lastWeek, [
      expense('only', 10, new Date(2026, 8, 9, 12).getTime()),
    ], 'CAD', null)).toEqual([]);
  });

  it('builds three calendar month buckets for a quarter', () => {
    const quarter: HomePeriod = { start: new Date(2026, 6, 1).getTime(), end: new Date(2026, 8, 30, 23, 59, 59, 999).getTime() };
    const series = buildRecapSeries({ timeframe: 'this_quarter' }, quarter, [
      expense('jul', 10, new Date(2026, 6, 4, 12).getTime()),
      expense('sep', 60, new Date(2026, 8, 4, 12).getTime()),
    ], 'CAD', null);

    expect(series.map(point => point.label)).toEqual(['Jul', 'Aug', 'Sep']);
    expect(series.map(point => point.value)).toEqual([10, 0, 60]);
    expect(series.find(point => point.isPeak)?.label).toBe('Sep');
  });

  it('adapts the bucket size to the span of an all-time or custom range', () => {
    const shortRange: HomePeriod = { start: new Date(2026, 8, 1).getTime(), end: new Date(2026, 8, 10, 23, 59, 59, 999).getTime() };
    const shortSeries = buildRecapSeries({ timeframe: 'custom', customStart: shortRange.start, customEnd: shortRange.end }, shortRange, [
      expense('a', 10, new Date(2026, 8, 1, 12).getTime()),
      expense('b', 20, new Date(2026, 8, 10, 12).getTime()),
    ], 'CAD', null);
    expect(shortSeries).toHaveLength(10);
    expect(shortSeries.map(point => point.label)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);

    const midRange: HomePeriod = { start: new Date(2026, 6, 1).getTime(), end: new Date(2026, 7, 9, 23, 59, 59, 999).getTime() };
    const midSeries = buildRecapSeries({ timeframe: 'custom', customStart: midRange.start, customEnd: midRange.end }, midRange, [
      expense('a', 10, new Date(2026, 6, 2, 12).getTime()),
      expense('b', 20, new Date(2026, 7, 1, 12).getTime()),
    ], 'CAD', null);
    expect(midSeries.map(point => point.label)).toEqual(['W1', 'W2', 'W3', 'W4', 'W5', 'W6']);

    const longRange: HomePeriod = { start: new Date(2025, 9, 1).getTime(), end: new Date(2026, 8, 30, 23, 59, 59, 999).getTime() };
    const longSeries = buildRecapSeries({ timeframe: 'all' }, longRange, [
      expense('a', 10, new Date(2025, 9, 2, 12).getTime()),
      expense('b', 20, new Date(2026, 8, 2, 12).getTime()),
    ], 'CAD', null);
    expect(longSeries).toHaveLength(12);
    // A range crossing a year boundary labels each month with its year, so the two
    // Octobers in the window are never indistinguishable.
    expect(longSeries[0].label).toBe('Oct 25');
    expect(longSeries[11].label).toBe('Sep 26');
  });

  it('normalizes mixed-currency buckets through the shared layer', () => {
    const series = buildRecapSeries('weekly', week, [
      expense('cad', 100, new Date(2026, 8, 14, 12).getTime(), 'dining', 'CAD'),
      expense('usd', 10, new Date(2026, 8, 18, 12).getTime(), 'dining', 'USD'),
    ], 'CAD', JSON.stringify({ CAD: 1, USD: 1.4 }));

    expect(series[0].value).toBeCloseTo(100);
    expect(series[4].value).toBeCloseTo(14);
    expect(series[0].isPeak).toBe(true);
  });
});

describe('RecapDataService', () => {
  it('derives weekly totals, biggest category, and a highlight from real expenses and income', async () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const service = new RecapDataService(source(
      [expense('a', 60, new Date(2026, 8, 15).getTime(), 'dining'), expense('b', 40, new Date(2026, 8, 16).getTime(), 'transport')],
      [income(200, new Date(2026, 8, 15).getTime())],
      { currency: 'CAD' },
      5,
    ));

    const read = await service.getRecap('weekly', now);
    expect(read.state).toBe('ready');
    expect(read.snapshot).toMatchObject({
      cadence: 'weekly', totalSpent: 100, totalEarned: 200, transactionCount: 2,
      affirmation: { kind: 'streak_days', value: 5 },
      currency: 'CAD',
    });
    expect(read.snapshot?.biggestCategory?.category).toBe('dining');
    // The contract owns numbers, never a guilt label.
    expect(read.snapshot && 'overspent' in read.snapshot).toBe(false);
    expect(read.snapshot?.series).toHaveLength(7);
    expect(read.snapshot?.series.filter(point => point.isPeak)).toHaveLength(1);
  });

  it('returns an empty series on a low-data period instead of faking bars', async () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const service = new RecapDataService(source([expense('solo', 20, new Date(2026, 8, 15).getTime())], [], { currency: 'CAD' }));
    const read = await service.getRecap('weekly', now);
    expect(read.state).toBe('ready');
    expect(read.snapshot?.series).toEqual([]);
  });

  it('returns an empty read when there is nothing to recap', async () => {
    const read = await new RecapDataService(source([])).getRecap('monthly', Date.now());
    expect(read).toEqual({ state: 'empty', snapshot: null });
    // An empty ledger stays honest for all-time too: no period is invented from a
    // missing anchor, and no zero snapshot is fabricated.
    expect(await new RecapDataService(source([])).getRecap({ timeframe: 'all' }, Date.now())).toEqual({ state: 'empty', snapshot: null });
  });

  it('reports offline and failure without a fabricated snapshot', async () => {
    const offlineSource: SpendingRecapDataSource = { ...source([]), getExpenses: vi.fn(async () => { throw new TypeError('offline'); }) };
    const offline = await new RecapDataService(offlineSource).getRecap('weekly');
    expect(offline).toMatchObject({ state: 'offline', snapshot: null, errorCode: 'offline' });

    const failureSource: SpendingRecapDataSource = { ...source([]), getExpenses: vi.fn(async () => { throw new Error('db'); }) };
    const failure = await new RecapDataService(failureSource).getRecap('weekly');
    expect(failure).toMatchObject({ state: 'failure', snapshot: null, errorCode: 'failure' });
  });

  it('reports the selected duration next to the legacy cadence it maps onto', async () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const expenses = [
      expense('jul', 10, new Date(2026, 6, 4, 12).getTime()),
      expense('aug', 20, new Date(2026, 7, 4, 12).getTime()),
    ];
    const service = new RecapDataService(source(expenses, [], { currency: 'CAD' }));

    const quarter = await service.getRecap({ timeframe: 'this_quarter' }, now);
    expect(quarter.snapshot).toMatchObject({ timeframe: 'this_quarter', cadence: 'monthly' });
    expect(quarter.snapshot?.period).toEqual({ start: new Date(2026, 6, 1).getTime(), end: new Date(2026, 8, 30, 23, 59, 59, 999).getTime() });
    expect(quarter.snapshot?.series.map(point => point.label)).toEqual(['Jul', 'Aug', 'Sep']);

    const legacyWeek = await new RecapDataService(source([
      expense('mon', 10, new Date(2026, 8, 14, 12).getTime()),
      expense('tue', 20, new Date(2026, 8, 15, 12).getTime()),
    ], [], { currency: 'CAD' })).getRecap('weekly', now);
    expect(legacyWeek.snapshot).toMatchObject({ timeframe: 'week', cadence: 'weekly' });
    expect(legacyWeek.snapshot?.period).toEqual(resolveRecapPeriod('weekly', now));
  });

  it('returns a ready all-time recap when the newest expense is months old', async () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const service = new RecapDataService(source([
      expense('feb', 25, new Date(2026, 1, 23, 9).getTime(), 'dining'),
      expense('may', 35, new Date(2026, 4, 8, 9).getTime(), 'transport'),
    ], [], { currency: 'CAD' }));

    const read = await service.getRecap({ timeframe: 'all' }, now);
    expect(read.state).toBe('ready');
    expect(read.snapshot?.period).toEqual({ start: new Date(2026, 1, 23).getTime(), end: now });
    expect(read.snapshot?.totalSpent).toBe(60);
    expect(read.snapshot?.transactionCount).toBe(2);
    // The adaptive style still applies to the real all-time span: one bucket per
    // month from February to September, with the true peak marked.
    expect(read.snapshot?.series.map(point => point.label)).toEqual(['Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep']);
    expect(read.snapshot?.series.find(point => point.isPeak)?.label).toBe('May');
    // All-time starts at the first record, so no record can precede it. The shared
    // equal-length prior window is therefore empty and the highlight says so
    // instead of inventing a comparison.
    expect(read.snapshot?.comparativeHighlight).toMatchObject({ direction: 'no_previous_data', previousTotal: 0 });
  });

  it('includes older and current-month expenses in the same all-time recap', async () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const service = new RecapDataService(source([
      expense('older', 40, new Date(2026, 3, 2, 9).getTime(), 'dining'),
      expense('current', 60, new Date(2026, 8, 10, 9).getTime(), 'transport'),
    ], [], { currency: 'CAD' }));

    const read = await service.getRecap({ timeframe: 'all' }, now);
    expect(read.state).toBe('ready');
    expect(read.snapshot?.period).toEqual({ start: new Date(2026, 3, 2).getTime(), end: now });
    expect(read.snapshot?.totalSpent).toBe(100);
    expect(read.snapshot?.transactionCount).toBe(2);
    expect(read.snapshot?.biggestCategory?.category).toBe('transport');
  });

  it('does not widen the month timeframe when older expenses exist', async () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const service = new RecapDataService(source([
      expense('older', 40, new Date(2026, 3, 2, 9).getTime(), 'dining'),
      expense('current', 60, new Date(2026, 8, 10, 9).getTime(), 'transport'),
    ], [], { currency: 'CAD' }));

    const read = await service.getRecap({ timeframe: 'month' }, now);
    expect(read.snapshot?.period).toEqual(resolveRecapPeriod({ timeframe: 'month' }, now));
    expect(read.snapshot?.period).toEqual({ start: new Date(2026, 8, 1).getTime(), end: new Date(2026, 8, 30, 23, 59, 59, 999).getTime() });
    expect(read.snapshot?.totalSpent).toBe(60);
    expect(read.snapshot?.transactionCount).toBe(1);
  });

  it('keeps a custom recap inside the requested bounds', async () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const customStart = new Date(2026, 4, 1).getTime();
    const customEnd = new Date(2026, 4, 31, 23, 59, 59, 999).getTime();
    const service = new RecapDataService(source([
      expense('before', 15, new Date(2026, 3, 30, 9).getTime()),
      expense('inside', 50, new Date(2026, 4, 12, 9).getTime()),
      expense('after', 25, new Date(2026, 5, 1, 9).getTime()),
    ], [], { currency: 'CAD' }));

    const read = await service.getRecap({ timeframe: 'custom', customStart, customEnd }, now);
    expect(read.state).toBe('ready');
    // The earliest record does not widen a custom range; the user bounds decide it.
    expect(read.snapshot?.period).toEqual({ start: customStart, end: customEnd });
    expect(read.snapshot?.totalSpent).toBe(50);
    expect(read.snapshot?.transactionCount).toBe(1);
  });
});
