import type { HomePeriod } from './HomeContracts';
import type { InsightTimeframe } from './InsightContracts';

// The one calendar-period resolver for every surface that filters by a duration
// (Insights, Spending Recap, Chat local answers). Pure and total: each timeframe
// maps to a concrete local-calendar window.
//
// Every boundary is computed from calendar fields (`new Date(year, month, day)`)
// rather than by adding a fixed number of milliseconds to a timestamp, so a
// window that contains a daylight saving transition still starts and ends at
// local midnight. Adding DAY_MS to a local midnight would land an hour early or
// late in such a zone, which would silently move a transaction into the wrong
// week at the boundary.

export const DAY_MS = 86_400_000;

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function startOfCalendarDay(value: number): number {
  const date = new Date(value);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

// Monday 00:00:00.000 of the calendar week that contains `value`. getDay() is 0
// for Sunday, so the offset converts it to a Monday-first index first.
export function startOfCalendarWeek(value: number): number {
  const date = new Date(value);
  const offset = (date.getDay() + 6) % 7;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - offset).getTime();
}

export function calendarWeek(value: number): HomePeriod {
  const start = new Date(startOfCalendarWeek(value));
  // The following Monday, built from the start date rather than by adding seven
  // days of milliseconds, so the week ends at local midnight on Sunday.
  const nextMonday = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7).getTime();
  return { start: start.getTime(), end: nextMonday - 1 };
}

export function calendarMonth(value: number): HomePeriod {
  const date = new Date(value);
  const year = date.getFullYear();
  const month = date.getMonth();
  return {
    start: new Date(year, month, 1).getTime(),
    // Day 0 of the following month is the last day of this one, so the year
    // rolls over without a special case.
    end: new Date(year, month + 1, 0, 23, 59, 59, 999).getTime(),
  };
}

export function calendarQuarter(value: number): HomePeriod {
  const date = new Date(value);
  const year = date.getFullYear();
  const firstMonth = Math.floor(date.getMonth() / 3) * 3;
  return {
    start: new Date(year, firstMonth, 1).getTime(),
    // Month index firstMonth + 3 may be 12, which `Date` reads as January of the
    // following year, so Q4 ends on 31 December without a special case.
    end: new Date(year, firstMonth + 3, 0, 23, 59, 59, 999).getTime(),
  };
}

export function shiftCalendarWeek(period: HomePeriod, weeks: number): HomePeriod {
  if (weeks === 0) return period;
  const anchor = new Date(period.start);
  return calendarWeek(new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + weeks * 7).getTime());
}

export function shiftCalendarMonth(period: HomePeriod, months: number): HomePeriod {
  if (months === 0) return period;
  const anchor = new Date(period.start);
  // January minus one month is read as December of the previous year.
  return calendarMonth(new Date(anchor.getFullYear(), anchor.getMonth() + months, 1).getTime());
}

export function shiftCalendarQuarter(period: HomePeriod, quarters: number): HomePeriod {
  if (quarters === 0) return period;
  const anchor = new Date(period.start);
  return calendarQuarter(new Date(anchor.getFullYear(), anchor.getMonth() + quarters * 3, 1).getTime());
}

// Resolves the selected timeframe into a concrete period. `earliestExpenseDate`
// is only needed for the "all" timeframe, which spans from the first record to
// now; without it, all-time falls back to the current month so the period is
// still well defined.
export function resolveTimeframePeriod(
  timeframe: InsightTimeframe,
  customStart: number | undefined,
  customEnd: number | undefined,
  now: number,
  earliestExpenseDate?: number,
): HomePeriod {
  switch (timeframe) {
    case 'week':
      return calendarWeek(now);
    case 'last_week':
      return shiftCalendarWeek(calendarWeek(now), -1);
    case 'month':
      return calendarMonth(now);
    case 'last_month':
      return shiftCalendarMonth(calendarMonth(now), -1);
    case 'this_quarter':
      return calendarQuarter(now);
    case 'last_quarter':
      return shiftCalendarQuarter(calendarQuarter(now), -1);
    case 'all': {
      const start = Number.isFinite(earliestExpenseDate)
        ? startOfCalendarDay(earliestExpenseDate as number)
        : calendarMonth(now).start;
      return { start, end: now };
    }
    case 'custom':
      if (Number.isFinite(customStart) && Number.isFinite(customEnd) && (customStart as number) <= (customEnd as number)) {
        return { start: customStart as number, end: customEnd as number };
      }
      return calendarMonth(now);
    default:
      return calendarMonth(now);
  }
}

// Calendar units compare against the calendar-previous unit, which is what a
// user means by "last week", "last month" or "last quarter". All-time and a
// custom range compare against the immediately preceding window of the same
// length, which is the only honest comparison available for an arbitrary range.
export function resolvePreviousTimeframePeriod(timeframe: InsightTimeframe, period: HomePeriod): HomePeriod {
  switch (timeframe) {
    case 'week':
    case 'last_week':
      return shiftCalendarWeek(period, -1);
    case 'month':
    case 'last_month':
      return shiftCalendarMonth(period, -1);
    case 'this_quarter':
    case 'last_quarter':
      return shiftCalendarQuarter(period, -1);
    default: {
      const length = period.end - period.start + 1;
      return { start: period.start - length, end: period.start - 1 };
    }
  }
}

export function monthLabel(value: number): string {
  return MONTH_LABELS[new Date(value).getMonth()];
}
