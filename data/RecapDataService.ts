import { resolveDisplayCurrency } from '../utils/currency';
import {
  DAY_MS, calendarMonth, monthLabel, resolveTimeframePeriod, resolvePreviousTimeframePeriod,
  shiftCalendarMonth, startOfCalendarDay,
} from './calendarPeriods';
import { normalizeCurrencyTotal } from './currencyNormalization';
import type { CurrencyRateMap } from './contracts';
import { buildCategories } from './HomeDataService';
import type { Expense } from '../types/database';
import type { HomePeriod } from './HomeContracts';
import type { InsightTimeframe, InsightTimeframeQuery } from './InsightContracts';
import type {
  SpendingRecapAffirmation, SpendingRecapBucketStyle, SpendingRecapCadence, SpendingRecapDataSource,
  SpendingRecapHighlight, SpendingRecapQuery, SpendingRecapRead, SpendingRecapSeriesPoint, SpendingRecapSnapshot,
} from './RecapContracts';

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// A chart needs at least two populated buckets to read as a cadence. Below that
// the series is empty rather than a row of fake zero bars.
const MIN_POPULATED_BUCKETS = 2;
// Above this span an adaptive bucket style switches from days to weeks, and from
// weeks to months, so a long custom range stays a readable micro chart.
const ADAPTIVE_DAILY_MAX_DAYS = 14;
const ADAPTIVE_WEEKLY_MAX_DAYS = 90;
const QUARTER_MONTH_BUCKETS = 3;

interface SeriesBucket {
  label: string;
  start: number;
  end: number;
}

// The legacy cadence values remain accepted so an existing route that passes
// `weekly` or `monthly` keeps working. Both map onto the shared eight-duration
// vocabulary rather than a second period rule.
export function normalizeRecapQuery(query: SpendingRecapCadence | SpendingRecapQuery): InsightTimeframeQuery {
  if (typeof query === 'string') return { timeframe: query === 'weekly' ? 'week' : 'month' };
  return query;
}

// The legacy cadence a timeframe reports to older copy. Only week and last week
// are weekly; every other duration is a multi-day window.
export function recapCadenceFor(timeframe: InsightTimeframe): SpendingRecapCadence {
  return timeframe === 'week' || timeframe === 'last_week' ? 'weekly' : 'monthly';
}

function daysInPeriod(period: HomePeriod): number {
  return Math.round((startOfCalendarDay(period.end) - startOfCalendarDay(period.start)) / DAY_MS) + 1;
}

// One bucket per calendar day, starting at local midnight, so a daylight saving
// transition inside the window cannot shift a day boundary by an hour.
function dayBuckets(period: HomePeriod, weekdayLabels: boolean): SeriesBucket[] {
  const start = new Date(period.start);
  return Array.from({ length: daysInPeriod(period) }, (_, index) => {
    const dayStart = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index);
    const nextDay = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index + 1).getTime();
    return {
      label: weekdayLabels ? WEEKDAY_LABELS[dayStart.getDay()] : String(dayStart.getDate()),
      start: dayStart.getTime(),
      end: Math.min(nextDay - 1, period.end),
    };
  });
}

// Bounded week-of-period buckets, labelled W1 to Wn.
function weekBuckets(period: HomePeriod): SeriesBucket[] {
  const start = new Date(period.start);
  const bucketCount = Math.max(1, Math.ceil(daysInPeriod(period) / 7));
  return Array.from({ length: bucketCount }, (_, index) => {
    const bucketStart = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index * 7).getTime();
    const nextBucket = new Date(start.getFullYear(), start.getMonth(), start.getDate() + (index + 1) * 7).getTime();
    return { label: `W${index + 1}`, start: bucketStart, end: Math.min(nextBucket - 1, period.end) };
  });
}

// One bucket per calendar month. `includeYear` keeps a range that crosses a year
// boundary unambiguous instead of repeating "Jan" for two different years.
function monthBuckets(period: HomePeriod, count: number, includeYear: boolean): SeriesBucket[] {
  const firstMonth = calendarMonth(period.start);
  return Array.from({ length: count }, (_, index) => {
    const month = shiftCalendarMonth(firstMonth, index);
    const label = includeYear
      ? `${monthLabel(month.start)} ${String(new Date(month.start).getFullYear()).slice(-2)}`
      : monthLabel(month.start);
    return { label, start: month.start, end: Math.min(month.end, period.end) };
  });
}

function monthSpan(period: HomePeriod): number {
  const start = new Date(period.start);
  const end = new Date(period.end);
  return (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth()) + 1;
}

export function resolveRecapBucketStyle(timeframe: InsightTimeframe, period: HomePeriod): SpendingRecapBucketStyle {
  if (timeframe === 'week' || timeframe === 'last_week') return 'day';
  if (timeframe === 'month' || timeframe === 'last_month') return 'week';
  if (timeframe === 'this_quarter' || timeframe === 'last_quarter') return 'month';
  const days = daysInPeriod(period);
  if (days <= ADAPTIVE_DAILY_MAX_DAYS) return 'day';
  if (days <= ADAPTIVE_WEEKLY_MAX_DAYS) return 'week';
  return 'month';
}

function bucketsFor(timeframe: InsightTimeframe, period: HomePeriod): SeriesBucket[] {
  const style = resolveRecapBucketStyle(timeframe, period);
  if (style === 'day') return dayBuckets(period, timeframe === 'week' || timeframe === 'last_week');
  if (style === 'week') return weekBuckets(period);
  if (timeframe === 'this_quarter' || timeframe === 'last_quarter') {
    return monthBuckets(period, QUARTER_MONTH_BUCKETS, false);
  }
  const spansYears = new Date(period.start).getFullYear() !== new Date(period.end).getFullYear();
  return monthBuckets(period, Math.max(1, monthSpan(period)), spansYears);
}

function bucketTotal(expenses: Expense[], start: number, end: number, displayCurrency: string, rates: CurrencyRateMap | string | null | undefined): number {
  const inRange = expenses
    .filter(expense => expense.date >= start && expense.date <= end)
    .map(expense => ({ amount: expense.amount, currency: expense.currency }));
  return normalizeCurrencyTotal(inRange, displayCurrency, rates).total;
}

// The per-duration series for the recap micro chart. Values come only from real
// expenses, normalized through the one shared currency layer. No bucket is
// padded or fabricated, and `isPeak` is set only on a bucket that actually holds
// spending. Fewer than two populated buckets returns an empty series so the
// chart hides rather than implying a cadence that did not happen.
export function buildRecapSeries(
  query: SpendingRecapCadence | SpendingRecapQuery,
  period: HomePeriod,
  expenses: Expense[],
  displayCurrency: string,
  rates: CurrencyRateMap | string | null | undefined,
): SpendingRecapSeriesPoint[] {
  const timeframe = normalizeRecapQuery(query).timeframe;
  const points = bucketsFor(timeframe, period).map(bucket => ({
    label: bucket.label,
    value: bucketTotal(expenses, bucket.start, bucket.end, displayCurrency, rates),
    isPeak: false,
  }));
  const populated = points.filter(point => point.value > 0).length;
  if (populated < MIN_POPULATED_BUCKETS) return [];
  let peakIndex = 0;
  for (let index = 1; index < points.length; index += 1) {
    if (points[index].value > points[peakIndex].value) peakIndex = index;
  }
  return points.map((point, index) => ({ ...point, isPeak: index === peakIndex }));
}

// Every duration resolves through the same calendar boundary rule as Insights,
// so the two surfaces can never disagree about what "last month" covers.
// `earliestExpenseDate` anchors the `all` duration on the first real record; it is
// optional so the legacy `resolveRecapPeriod('weekly', now)` call still works.
export function resolveRecapPeriod(
  query: SpendingRecapCadence | SpendingRecapQuery,
  now: number,
  earliestExpenseDate?: number,
): HomePeriod {
  const normalized = normalizeRecapQuery(query);
  return resolveTimeframePeriod(
    normalized.timeframe, normalized.customStart, normalized.customEnd, now, earliestExpenseDate,
  );
}

export function resolvePreviousRecapPeriod(period: HomePeriod): HomePeriod {
  const length = period.end - period.start + 1;
  return { start: period.start - length, end: period.start - 1 };
}

// Descriptive and neutral by construction. "Higher" is a direction, not a
// rebuke, and there is no branch that says the user failed or overspent.
export function buildRecapHighlight(currentTotal: number, previousTotal: number): SpendingRecapHighlight {
  const changeAmount = currentTotal - previousTotal;
  const hasPrevious = previousTotal > 0;
  const changePercent = hasPrevious ? (changeAmount / previousTotal) * 100 : null;
  const direction = !hasPrevious ? 'no_previous_data' : changeAmount > 0 ? 'up' : changeAmount < 0 ? 'down' : 'unchanged';
  const text = direction === 'no_previous_data'
    ? 'Here is where this period went.'
    : direction === 'unchanged'
      ? 'Spending is level with the previous period.'
      : `Spending is ${Math.abs(changePercent ?? 0).toFixed(0)}% ${direction === 'up' ? 'higher' : 'lower'} than the previous period.`;
  return { direction, currentTotal, previousTotal, changeAmount, changePercent, text };
}

// Always produces a real, affirming value so the recap closes on a positive note
// even when spending was high (FR-23.4). The screen turns kind + value into copy.
export function buildRecapAffirmation(
  streak: number,
  totalEarned: number,
  currency: string,
  transactionCount: number,
): SpendingRecapAffirmation {
  if (streak > 0) return { kind: 'streak_days', value: streak };
  if (totalEarned > 0) return { kind: 'income_logged', value: totalEarned, currency };
  return { kind: 'transactions_tracked', value: transactionCount };
}

export class RecapDataService {
  constructor(private readonly source: SpendingRecapDataSource) {}

  async getRecap(query: SpendingRecapCadence | SpendingRecapQuery, now = Date.now()): Promise<SpendingRecapRead> {
    try {
      const [expenses, currency, rates, streak] = await Promise.all([
        this.source.getExpenses(),
        this.source.getSetting('currency'),
        this.source.getSetting('conversion_rates'),
        this.source.getStreak(),
      ]);
      if (expenses.length === 0) return { state: 'empty', snapshot: null };

      const normalized = normalizeRecapQuery(query);
      const timeframe = normalized.timeframe;
      // The earliest real record anchors the `all` duration. It is derived from the
      // expenses already loaded above, so no second database read is added. Without
      // it `all` falls back to the current month while the headline claims history.
      const earliest = expenses.reduce<number | undefined>(
        (min, expense) => (Number.isFinite(expense.date) && (min === undefined || expense.date < min) ? expense.date : min),
        undefined,
      );
      const period = resolveRecapPeriod(normalized, now, earliest);
      const previousPeriod = resolvePreviousTimeframePeriod(timeframe, period);
      const current = expenses.filter(expense => expense.date >= period.start && expense.date <= period.end);
      const previous = expenses.filter(expense => expense.date >= previousPeriod.start && expense.date <= previousPeriod.end);
      if (current.length === 0) return { state: 'empty', snapshot: null };

      const displayCurrency = resolveDisplayCurrency(currency, current[0]?.currency);
      const spent = normalizeCurrencyTotal(current.map(expense => ({ amount: expense.amount, currency: expense.currency })), displayCurrency, rates);
      const incomes = await this.source.getIncomesForPeriod(period.start, period.end);
      const earned = normalizeCurrencyTotal(incomes.map(income => ({ amount: income.amount, currency: income.currency })), displayCurrency, rates);
      const previousTotal = normalizeCurrencyTotal(previous.map(expense => ({ amount: expense.amount, currency: expense.currency })), displayCurrency, rates).total;
      const categories = buildCategories(current, displayCurrency, rates);
      const series = buildRecapSeries(normalized, period, current, displayCurrency, rates);
      const missingRates = [...new Set([...spent.missingRates, ...earned.missingRates])];

      const snapshot: SpendingRecapSnapshot = {
        cadence: recapCadenceFor(timeframe),
        timeframe,
        period,
        totalSpent: spent.total,
        totalEarned: earned.total,
        transactionCount: current.length,
        biggestCategory: categories[0] ?? null,
        comparativeHighlight: buildRecapHighlight(spent.total, previousTotal),
        affirmation: buildRecapAffirmation(streak, earned.total, displayCurrency, current.length),
        series,
        currency: displayCurrency,
        generatedAt: now,
        normalization: { complete: missingRates.length === 0, missingRates },
      };
      return { state: 'ready', snapshot };
    } catch (error) {
      const isOffline = error instanceof TypeError;
      return { state: isOffline ? 'offline' : 'failure', snapshot: null, errorCode: isOffline ? 'offline' : 'failure' };
    }
  }
}
