import type { Expense } from '../types/database';
import {
  calendarMonth, calendarQuarter, calendarWeek, resolvePreviousTimeframePeriod, resolveTimeframePeriod,
  shiftCalendarMonth, shiftCalendarQuarter, shiftCalendarWeek,
} from '../data/calendarPeriods';
import type { InsightTimeframe } from '../data/InsightContracts';
import { formatCurrency, resolveDisplayCurrency } from '../utils/currency';
import { buildComparisonChart, buildDonutChart, type ChatChartSpec } from './chatCharts';

// Phase 11 D7. The local analytical answer path for chat.
//
// This module answers a small, fixed set of analytical questions from the user's own
// ledger with plain reads and no network call of any kind. It imports no provider
// client and its port has no secret accessor, so neither a request nor a key read is
// possible on this path: with no connection or no key configured, chat can still
// answer these instead of showing an error card.
//
// Anything this module does not recognise is reported as `cannot_answer`. It never
// guesses at an intent and never returns a total it did not read, which is the whole
// difference between degrading honestly and inventing an answer.
//
// Every period is resolved by the one shared calendar resolver in
// data/calendarPeriods.ts, the same one Insights and the Spending Recap use, so a
// chat answer can never disagree with the screen about where a week or a quarter
// starts.

export type LocalAnswerIntent =
  | 'week_total'
  | 'last_week_total'
  | 'month_total'
  | 'last_month_total'
  | 'quarter_total'
  | 'last_quarter_total'
  | 'category_breakdown'
  | 'recent_expenses'
  | 'period_comparison';

export type LocalAnswerUnavailableReason =
  // The question is not one of the supported analytics, so it needs a remote answer.
  | 'unsupported_question'
  // The question is supported but the ledger has nothing to show for it.
  | 'no_data';

// The read port. DatabaseService satisfies it structurally, so the resolver adds no
// second reader and no SQL of its own. There is deliberately no secret or provider
// member here: a key read is impossible by construction.
export interface LocalAnswerPort {
  getSetting(key: string): Promise<string | null>;
  getMonthlySummary(startDate: number, endDate: number): Promise<{ totalSpent: number; expenseCount: number }>;
  getExpensesByCategoryInRange(startDate: number, endDate: number): Promise<{ category: string; total: number }[]>;
  getRecentExpenses(limit: number): Promise<Expense[]>;
  getCategories(): Promise<{ id: string; title: string }[]>;
}

// One row a chat card can render and open, in the same shape the S-08 route already
// takes. `category` stays the stored id; the surface resolves its title the way it
// already does for every other expense row.
export interface LocalAnswerExpense {
  expenseId: string;
  merchant: string;
  amount: number;
  currency: string;
  category: string;
  date: number;
  route: { screen: 'S-08'; id: string };
}

export type LocalAnswer =
  | {
      status: 'answered';
      intent: LocalAnswerIntent;
      // Ready to render as the assistant bubble body. Amounts go through the shared
      // formatter, so the symbol and the grouping come from data.
      text: string;
      // The same chart contract the surface renders for a remote answer. Null when
      // the intent has no chart (a total, for example).
      chart: ChatChartSpec | null;
      // Populated for `recent_expenses` only, empty for every other intent.
      expenses: LocalAnswerExpense[];
    }
  | { status: 'cannot_answer'; reason: LocalAnswerUnavailableReason };

export const LOCAL_ANSWER_RECENT_LIMIT = 5;

// The seven day-based totals share one answer path; only the period and the
// label differ, so a new duration cannot answer with a different sentence shape.
const TOTAL_TIMEFRAMES: Partial<Record<LocalAnswerIntent, InsightTimeframe>> = {
  week_total: 'week',
  last_week_total: 'last_week',
  month_total: 'month',
  last_month_total: 'last_month',
  quarter_total: 'this_quarter',
  last_quarter_total: 'last_quarter',
};

const TOTAL_LABELS: Partial<Record<LocalAnswerIntent, string>> = {
  week_total: 'This week',
  last_week_total: 'Last week',
  month_total: 'This month',
  last_month_total: 'Last month',
  quarter_total: 'This quarter',
  last_quarter_total: 'Last quarter',
};

// Comparison copy is title case because the existing chat cards render it that way.
// `previous` is the label of the calendar-previous unit, which the shared resolver
// computes; for a comparison anchored on "last week" the previous unit is the week
// before it, so the copy says so rather than claiming "last week" twice.
const COMPARISON_LABELS: Partial<Record<InsightTimeframe, { current: string; previous: string }>> = {
  week: { current: 'This Week', previous: 'Last Week' },
  last_week: { current: 'Last Week', previous: 'The Week Before' },
  month: { current: 'This Month', previous: 'Last Month' },
  last_month: { current: 'Last Month', previous: 'The Month Before' },
  this_quarter: { current: 'This Quarter', previous: 'Last Quarter' },
  last_quarter: { current: 'Last Quarter', previous: 'The Quarter Before' },
};

const DEFAULT_COMPARISON_LABELS = { current: 'This Month', previous: 'Last Month' };

export function localAnswerWeekRange(now: number): { start: number; end: number } {
  return calendarWeek(now);
}

export function localAnswerLastWeekRange(now: number): { start: number; end: number } {
  return shiftCalendarWeek(calendarWeek(now), -1);
}

export function localAnswerMonthRange(now: number): { start: number; end: number } {
  return calendarMonth(now);
}

export function localAnswerPreviousMonthRange(now: number): { start: number; end: number } {
  return shiftCalendarMonth(calendarMonth(now), -1);
}

export function localAnswerQuarterRange(now: number): { start: number; end: number } {
  return calendarQuarter(now);
}

export function localAnswerLastQuarterRange(now: number): { start: number; end: number } {
  return shiftCalendarQuarter(calendarQuarter(now), -1);
}

// The earliest mention wins, so "compare last month to this month" is anchored on
// the first period the user named rather than always on the current one.
function firstMention(lower: string, patterns: [RegExp, InsightTimeframe][]): InsightTimeframe | null {
  let best: { index: number; timeframe: InsightTimeframe } | null = null;
  for (const [pattern, timeframe] of patterns) {
    const match = pattern.exec(lower);
    if (match && (best === null || match.index < best.index)) best = { index: match.index, timeframe };
  }
  return best?.timeframe ?? null;
}

function comparisonTimeframe(lower: string): InsightTimeframe {
  if (/\bquarter\b/.test(lower)) {
    return firstMention(lower, [
      [/\blast quarter\b/, 'last_quarter'],
      [/\b(this|current) quarter\b/, 'this_quarter'],
      [/\bquarter\b/, 'this_quarter'],
    ]) ?? 'this_quarter';
  }
  if (/\bweek\b/.test(lower)) {
    return firstMention(lower, [
      [/\blast week\b/, 'last_week'],
      [/\b(this|current) week\b/, 'week'],
      [/\bweek\b/, 'week'],
    ]) ?? 'week';
  }
  return firstMention(lower, [
    [/\blast month\b/, 'last_month'],
    [/\b(this|current) month\b/, 'month'],
    [/\bmonth\b/, 'month'],
  ]) ?? 'month';
}

// Ordered, and every literal is lowercase because the input is lowercased first.
// The order is the disambiguation: a comparison question mentions a period, and a
// category question mentions spending, so both are matched before the period totals.
// Within the totals, "last" is tested before the plain unit so "last week" cannot
// fall through to the "this week" pattern.
export function classifyLocalQuestion(question: string): LocalAnswerIntent | null {
  const lower = question.toLowerCase();
  if (/\b(compare|compared|versus)\b|\bvs\b|difference between|more than (last|previous)/.test(lower)) return 'period_comparison';
  if (/by category|category breakdown|breakdown|categories|where did my money go/.test(lower)) return 'category_breakdown';
  if (/recent|latest|newest|last few|show .*(expenses|transactions)|what did i spend/.test(lower)) return 'recent_expenses';
  if (/\b(last quarter|previous quarter)\b/.test(lower)) return 'last_quarter_total';
  if (/\b(this quarter|current quarter|quarter so far)\b/.test(lower)) return 'quarter_total';
  if (/\b(last month|previous month)\b/.test(lower)) return 'last_month_total';
  if (/\b(this month|current month|month so far|last 30 days|past month)\b/.test(lower)) return 'month_total';
  if (/\b(last week|previous week)\b/.test(lower)) return 'last_week_total';
  if (/\b(this week|past week|last 7 days|week so far)\b/.test(lower)) return 'week_total';
  return null;
}

function toLocalAnswerExpense(expense: Expense): LocalAnswerExpense {
  return {
    expenseId: expense.id,
    merchant: expense.merchant,
    amount: expense.amount,
    currency: expense.currency,
    category: expense.category,
    date: expense.date,
    route: { screen: 'S-08', id: expense.id },
  };
}

function categoryLabel(categoryId: string, titles: Map<string, string>): string {
  // Falls back to the stored id rather than inventing a prettier name for a category
  // that has no row, so a label always traces to data.
  return titles.get(categoryId) ?? categoryId;
}

function expenseCountText(count: number): string {
  return `${count} ${count === 1 ? 'expense' : 'expenses'}`;
}

export async function answerLocalQuestion(
  port: LocalAnswerPort,
  question: string,
  now = Date.now(),
): Promise<LocalAnswer> {
  const intent = classifyLocalQuestion(question);
  if (!intent) return { status: 'cannot_answer', reason: 'unsupported_question' };

  const currency = resolveDisplayCurrency(await port.getSetting('currency'));

  if (intent === 'recent_expenses') {
    const recent = await port.getRecentExpenses(LOCAL_ANSWER_RECENT_LIMIT);
    if (recent.length === 0) return { status: 'cannot_answer', reason: 'no_data' };
    const lines = recent.map(expense => `${expense.merchant} ${formatCurrency(expense.amount, expense.currency, currency)}`);
    const opening = recent.length === 1 ? 'Your most recent expense' : `Your ${recent.length} most recent expenses`;
    return {
      status: 'answered',
      intent,
      text: `${opening}: ${lines.join(', ')}.`,
      chart: null,
      expenses: recent.map(toLocalAnswerExpense),
    };
  }

  if (intent === 'category_breakdown') {
    const range = localAnswerMonthRange(now);
    const totals = await port.getExpensesByCategoryInRange(range.start, range.end);
    const positive = totals.filter(row => Number.isFinite(row.total) && row.total > 0).sort((a, b) => b.total - a.total);
    if (positive.length === 0) return { status: 'cannot_answer', reason: 'no_data' };
    const categories = await port.getCategories();
    const titles = new Map(categories.map(category => [category.id, category.title]));
    const data = positive.map(row => ({ label: categoryLabel(row.category, titles), value: row.total }));
    const led = data[0];
    return {
      status: 'answered',
      intent,
      text: `This month you spent ${formatCurrency(led.value, currency)} in ${led.label}, across ${data.length} ${data.length === 1 ? 'category' : 'categories'}.`,
      chart: buildDonutChart('Spending by Category', currency, data),
      expenses: [],
    };
  }

  if (intent === 'period_comparison') {
    const timeframe = comparisonTimeframe(question.toLowerCase());
    const labels = COMPARISON_LABELS[timeframe] ?? DEFAULT_COMPARISON_LABELS;
    const currentRange = resolveTimeframePeriod(timeframe, undefined, undefined, now);
    const previousRange = resolvePreviousTimeframePeriod(timeframe, currentRange);
    const [current, previous] = await Promise.all([
      port.getMonthlySummary(currentRange.start, currentRange.end),
      port.getMonthlySummary(previousRange.start, previousRange.end),
    ]);
    // A zero total is a real answer, so this intent answers even on an empty ledger.
    const comparison = previous.totalSpent > 0
      ? `${labels.previous} was ${formatCurrency(previous.totalSpent, currency)}.`
      : `${labels.previous} had no recorded spending.`;
    return {
      status: 'answered',
      intent,
      text: `${labels.current} you spent ${formatCurrency(current.totalSpent, currency)} across ${expenseCountText(current.expenseCount)}. ${comparison}`,
      chart: buildComparisonChart('Spending Comparison', currency, { label: labels.current, value: current.totalSpent }, { label: labels.previous, value: previous.totalSpent }),
      expenses: [],
    };
  }

  const timeframe = TOTAL_TIMEFRAMES[intent] ?? 'month';
  const range = resolveTimeframePeriod(timeframe, undefined, undefined, now);
  const summary = await port.getMonthlySummary(range.start, range.end);
  return {
    status: 'answered',
    intent,
    text: `${TOTAL_LABELS[intent] ?? 'This month'} you spent ${formatCurrency(summary.totalSpent, currency)} across ${expenseCountText(summary.expenseCount)}.`,
    chart: null,
    expenses: [],
  };
}
