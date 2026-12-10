import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Expense } from '../types/database';
import {
  answerLocalQuestion, classifyLocalQuestion, localAnswerLastQuarterRange, localAnswerLastWeekRange,
  localAnswerMonthRange, localAnswerPreviousMonthRange, localAnswerQuarterRange,
  localAnswerWeekRange, LOCAL_ANSWER_RECENT_LIMIT, type LocalAnswerPort,
} from './localAnswers';

const NOW = new Date(2026, 9, 24, 12, 0, 0).getTime();
const MONTH = localAnswerMonthRange(NOW);
const PREVIOUS_MONTH = localAnswerPreviousMonthRange(NOW);
const WEEK = localAnswerWeekRange(NOW);
const LAST_WEEK = localAnswerLastWeekRange(NOW);
const QUARTER = localAnswerQuarterRange(NOW);
const LAST_QUARTER = localAnswerLastQuarterRange(NOW);

const expense = (overrides: Partial<Expense> = {}): Expense => ({
  id: 'e1', merchant: 'Cafe', amount: 20, currency: 'USD', category: 'dining',
  scanned: 0, date: NOW, created_at: NOW, ...overrides,
});

interface PortCalls {
  summary: { start: number; end: number }[];
  categories: { start: number; end: number }[];
  recent: number[];
  settings: string[];
}

function port(overrides: Partial<LocalAnswerPort> = {}) {
  const calls: PortCalls = { summary: [], categories: [], recent: [], settings: [] };
  const summaryByRange = new Map<string, { totalSpent: number; expenseCount: number }>();
  const categoriesByRange = new Map<string, { category: string; total: number }[]>();

  const base: LocalAnswerPort = {
    async getSetting(key) {
      calls.settings.push(key);
      return 'USD';
    },
    async getMonthlySummary(start, end) {
      calls.summary.push({ start, end });
      return summaryByRange.get(`${start}-${end}`) ?? { totalSpent: 0, expenseCount: 0 };
    },
    async getExpensesByCategoryInRange(start, end) {
      calls.categories.push({ start, end });
      return categoriesByRange.get(`${start}-${end}`) ?? [];
    },
    async getRecentExpenses(limit) {
      calls.recent.push(limit);
      return [];
    },
    async getCategories() {
      return [{ id: 'dining', title: 'Dining' }, { id: 'groceries', title: 'Groceries' }];
    },
  };

  const answers: LocalAnswerPort = { ...base, ...overrides };
  return {
    calls,
    port: answers,
    setSummary: (start: number, end: number, value: { totalSpent: number; expenseCount: number }) => summaryByRange.set(`${start}-${end}`, value),
    setCategories: (start: number, end: number, value: { category: string; total: number }[]) => categoriesByRange.set(`${start}-${end}`, value),
  };
}

describe('local answer intent classification', () => {
  it('recognises the five supported analytics', () => {
    expect(classifyLocalQuestion('How much did I spend this week?')).toBe('week_total');
    expect(classifyLocalQuestion('How much did I spend this month?')).toBe('month_total');
    expect(classifyLocalQuestion('Show my spending by category')).toBe('category_breakdown');
    expect(classifyLocalQuestion('Show my recent expenses')).toBe('recent_expenses');
    expect(classifyLocalQuestion('Compare this month to last month')).toBe('period_comparison');
  });

  it('matches lowercase words only, so a differently cased question still classifies', () => {
    expect(classifyLocalQuestion('HOW MUCH DID I SPEND THIS MONTH')).toBe('month_total');
    expect(classifyLocalQuestion('What did I spend recently?')).toBe('recent_expenses');
  });

  it('returns nothing for a question it cannot answer from the ledger', () => {
    expect(classifyLocalQuestion('What is my budget?')).toBeNull();
    expect(classifyLocalQuestion('Hello')).toBeNull();
    expect(classifyLocalQuestion('How am I doing?')).toBeNull();
    expect(classifyLocalQuestion('')).toBeNull();
  });

  it('matches a comparison before the period it mentions', () => {
    expect(classifyLocalQuestion('this month versus last month')).toBe('period_comparison');
  });

  it('recognises every supported duration total, including last week, last month and both quarters', () => {
    expect(classifyLocalQuestion('How much did I spend last week?')).toBe('last_week_total');
    expect(classifyLocalQuestion('How much did I spend last month?')).toBe('last_month_total');
    expect(classifyLocalQuestion('How much did I spend this quarter?')).toBe('quarter_total');
    expect(classifyLocalQuestion('How much did I spend last quarter?')).toBe('last_quarter_total');
    // A duration question that names a previous unit must not fall through to the
    // current-unit pattern of the same family.
    expect(classifyLocalQuestion('previous week spending')).toBe('last_week_total');
    expect(classifyLocalQuestion('previous quarter spending')).toBe('last_quarter_total');
  });
});

describe('local answer periods', () => {
  it('covers the Monday to Sunday calendar week that contains now', () => {
    // 24 October 2026 is a Saturday, so the week is Monday 19 to Sunday 25.
    expect(WEEK.start).toBe(new Date(2026, 9, 19).getTime());
    expect(WEEK.end).toBe(new Date(2026, 9, 25, 23, 59, 59, 999).getTime());
    expect(new Date(WEEK.start).getDay()).toBe(1);
    expect(WEEK.start).toBeLessThanOrEqual(NOW);
    expect(WEEK.end).toBeGreaterThanOrEqual(NOW);
  });

  it('covers the previous calendar week and the two most recent quarters', () => {
    expect(LAST_WEEK).toEqual({
      start: new Date(2026, 9, 12).getTime(),
      end: new Date(2026, 9, 18, 23, 59, 59, 999).getTime(),
    });
    expect(QUARTER).toEqual({
      start: new Date(2026, 9, 1).getTime(),
      end: new Date(2026, 11, 31, 23, 59, 59, 999).getTime(),
    });
    expect(LAST_QUARTER).toEqual({
      start: new Date(2026, 6, 1).getTime(),
      end: new Date(2026, 8, 30, 23, 59, 59, 999).getTime(),
    });
    // January resolves its previous month and quarter into the previous year.
    const january = new Date(2026, 0, 20, 12).getTime();
    expect(localAnswerPreviousMonthRange(january)).toEqual({
      start: new Date(2025, 11, 1).getTime(),
      end: new Date(2025, 11, 31, 23, 59, 59, 999).getTime(),
    });
    expect(localAnswerLastQuarterRange(january)).toEqual({
      start: new Date(2025, 9, 1).getTime(),
      end: new Date(2025, 11, 31, 23, 59, 59, 999).getTime(),
    });
  });

  it('covers the calendar month and the one before it', () => {
    expect(new Date(MONTH.start).getDate()).toBe(1);
    expect(new Date(MONTH.start).getMonth()).toBe(9);
    expect(new Date(PREVIOUS_MONTH.start).getMonth()).toBe(8);
    expect(PREVIOUS_MONTH.start).toBeLessThan(PREVIOUS_MONTH.end);
    expect(PREVIOUS_MONTH.end).toBeLessThan(MONTH.start);
  });
});

describe('local answer resolver', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('answers the week total from the week range', async () => {
    const { port: readPort, calls, setSummary } = port();
    setSummary(WEEK.start, WEEK.end, { totalSpent: 125.5, expenseCount: 4 });

    const answer = await answerLocalQuestion(readPort, 'How much did I spend this week?', NOW);

    expect(answer).toMatchObject({ status: 'answered', intent: 'week_total', chart: null, expenses: [] });
    expect(answer.status === 'answered' && answer.text).toBe('This week you spent $125.50 across 4 expenses.');
    expect(calls.summary).toEqual([{ start: WEEK.start, end: WEEK.end }]);
  });

  it('answers the month total from the month range', async () => {
    const { port: readPort, calls, setSummary } = port();
    setSummary(MONTH.start, MONTH.end, { totalSpent: 900, expenseCount: 1 });

    const answer = await answerLocalQuestion(readPort, 'How much did I spend this month?', NOW);

    expect(answer.status === 'answered' && answer.text).toBe('This month you spent $900 across 1 expense.');
    expect(calls.summary).toEqual([{ start: MONTH.start, end: MONTH.end }]);
  });

  it('answers a category breakdown with the chart contract the chat already renders', async () => {
    const { port: readPort, setCategories } = port();
    setCategories(MONTH.start, MONTH.end, [
      { category: 'dining', total: 300 },
      { category: 'groceries', total: 120 },
      { category: 'other', total: 0 },
    ]);

    const answer = await answerLocalQuestion(readPort, 'Show my spending by category', NOW);

    expect(answer.status).toBe('answered');
    if (answer.status !== 'answered') return;
    expect(answer.intent).toBe('category_breakdown');
    expect(answer.chart).toEqual({
      kind: 'donut',
      title: 'Spending by Category',
      currency: 'USD',
      data: [{ label: 'Dining', value: 300 }, { label: 'Groceries', value: 120 }],
    });
    expect(answer.text).toBe('This month you spent $300 in Dining, across 2 categories.');
  });

  it('answers recent expenses as rows that open the detail route', async () => {
    const { port: readPort, calls } = port({
      getRecentExpenses: async () => [expense({ id: 'e7', merchant: 'Kiosk', amount: 3.5 })],
    });

    const answer = await answerLocalQuestion(readPort, 'Show my recent expenses', NOW);

    expect(calls.recent).toEqual([]);
    expect(answer.status).toBe('answered');
    if (answer.status !== 'answered') return;
    expect(answer.expenses).toEqual([{
      expenseId: 'e7',
      merchant: 'Kiosk',
      amount: 3.5,
      currency: 'USD',
      category: 'dining',
      date: NOW,
      route: { screen: 'S-08', id: 'e7' },
    }]);
    expect(answer.text).toBe('Your most recent expense: Kiosk $3.50.');
  });

  it('asks for a bounded recent list rather than the whole ledger', async () => {
    const recent = vi.fn(async () => [expense()]);
    const { port: readPort } = port({ getRecentExpenses: recent });

    await answerLocalQuestion(readPort, 'Show my recent expenses', NOW);

    expect(recent).toHaveBeenCalledWith(LOCAL_ANSWER_RECENT_LIMIT);
  });

  it('compares the month against the previous month with a comparison chart', async () => {
    const { port: readPort, setSummary } = port();
    setSummary(MONTH.start, MONTH.end, { totalSpent: 500, expenseCount: 6 });
    setSummary(PREVIOUS_MONTH.start, PREVIOUS_MONTH.end, { totalSpent: 400, expenseCount: 5 });

    const answer = await answerLocalQuestion(readPort, 'Compare this month to last month', NOW);

    expect(answer.status).toBe('answered');
    if (answer.status !== 'answered') return;
    expect(answer.text).toBe('This Month you spent $500 across 6 expenses. Last Month was $400.');
    expect(answer.chart).toEqual({
      kind: 'bar',
      title: 'Spending Comparison',
      currency: 'USD',
      data: [{ label: 'This Month', value: 500 }, { label: 'Last Month', value: 400 }],
    });
  });

  it('compares weeks when the question names a week', async () => {
    const { port: readPort, calls, setSummary } = port();
    setSummary(WEEK.start, WEEK.end, { totalSpent: 60, expenseCount: 2 });

    const answer = await answerLocalQuestion(readPort, 'Compare this week to last week', NOW);

    expect(answer.status).toBe('answered');
    if (answer.status !== 'answered') return;
    expect(answer.text).toContain('This Week you spent $60 across 2 expenses.');
    expect(calls.summary.map(call => call.start)).toEqual([WEEK.start, WEEK.start - 7 * 86_400_000]);
  });

  it('states a month with no spending in the previous window instead of a percentage of zero', async () => {
    const { port: readPort, setSummary } = port();
    setSummary(MONTH.start, MONTH.end, { totalSpent: 90, expenseCount: 3 });

    const answer = await answerLocalQuestion(readPort, 'Compare this month to last month', NOW);

    expect(answer.status === 'answered' && answer.text).toBe('This Month you spent $90 across 3 expenses. Last Month had no recorded spending.');
  });

  it('returns a typed cannot answer for a question outside the supported set, with no read at all', async () => {
    const { port: readPort, calls } = port();

    const answer = await answerLocalQuestion(readPort, 'What is my budget?', NOW);

    expect(answer).toEqual({ status: 'cannot_answer', reason: 'unsupported_question' });
    expect(calls.summary).toEqual([]);
    expect(calls.categories).toEqual([]);
    expect(calls.recent).toEqual([]);
  });

  it('answers a real zero for an empty ledger total rather than refusing', async () => {
    const { port: readPort } = port();

    const answer = await answerLocalQuestion(readPort, 'How much did I spend this month?', NOW);

    expect(answer.status === 'answered' && answer.text).toBe('This month you spent $0 across 0 expenses.');
  });

  it('answers last week and last quarter from the shared calendar boundaries', async () => {
    const { port: readPort, calls, setSummary } = port();
    setSummary(LAST_WEEK.start, LAST_WEEK.end, { totalSpent: 42, expenseCount: 2 });
    setSummary(LAST_QUARTER.start, LAST_QUARTER.end, { totalSpent: 700, expenseCount: 9 });

    const lastWeek = await answerLocalQuestion(readPort, 'How much did I spend last week?', NOW);
    expect(lastWeek).toMatchObject({ status: 'answered', intent: 'last_week_total' });
    expect(lastWeek.status === 'answered' && lastWeek.text).toBe('Last week you spent $42 across 2 expenses.');

    const lastQuarter = await answerLocalQuestion(readPort, 'How much did I spend last quarter?', NOW);
    expect(lastQuarter).toMatchObject({ status: 'answered', intent: 'last_quarter_total' });
    expect(lastQuarter.status === 'answered' && lastQuarter.text).toBe('Last quarter you spent $700 across 9 expenses.');

    expect(calls.summary).toEqual([
      { start: LAST_WEEK.start, end: LAST_WEEK.end },
      { start: LAST_QUARTER.start, end: LAST_QUARTER.end },
    ]);
  });

  it('answers this quarter and last month from the shared calendar boundaries', async () => {
    const { port: readPort, calls, setSummary } = port();
    setSummary(QUARTER.start, QUARTER.end, { totalSpent: 310, expenseCount: 4 });
    setSummary(PREVIOUS_MONTH.start, PREVIOUS_MONTH.end, { totalSpent: 95, expenseCount: 1 });

    const quarter = await answerLocalQuestion(readPort, 'How much did I spend this quarter?', NOW);
    expect(quarter.status === 'answered' && quarter.text).toBe('This quarter you spent $310 across 4 expenses.');

    const lastMonth = await answerLocalQuestion(readPort, 'How much did I spend last month?', NOW);
    expect(lastMonth.status === 'answered' && lastMonth.text).toBe('Last month you spent $95 across 1 expense.');

    expect(calls.summary).toEqual([
      { start: QUARTER.start, end: QUARTER.end },
      { start: PREVIOUS_MONTH.start, end: PREVIOUS_MONTH.end },
    ]);
  });

  it('compares quarters and anchors on the first period the question names', async () => {
    const { port: readPort, calls, setSummary } = port();
    setSummary(QUARTER.start, QUARTER.end, { totalSpent: 500, expenseCount: 5 });
    setSummary(LAST_QUARTER.start, LAST_QUARTER.end, { totalSpent: 400, expenseCount: 4 });

    const answer = await answerLocalQuestion(readPort, 'Compare this quarter to last quarter', NOW);

    expect(answer.status).toBe('answered');
    if (answer.status !== 'answered') return;
    expect(answer.text).toBe('This Quarter you spent $500 across 5 expenses. Last Quarter was $400.');
    expect(answer.chart).toEqual({
      kind: 'bar',
      title: 'Spending Comparison',
      currency: 'USD',
      data: [{ label: 'This Quarter', value: 500 }, { label: 'Last Quarter', value: 400 }],
    });
    expect(calls.summary).toEqual([
      { start: QUARTER.start, end: QUARTER.end },
      { start: LAST_QUARTER.start, end: LAST_QUARTER.end },
    ]);

    // Anchored on the first period named, so a comparison starting at last month
    // compares September against August rather than against the current month.
    const reverse = await answerLocalQuestion(readPort, 'compare last month to this month', NOW);
    expect(reverse.status === 'answered' && reverse.text.startsWith('Last Month you spent')).toBe(true);
    expect(calls.summary.slice(2)).toEqual([
      { start: PREVIOUS_MONTH.start, end: PREVIOUS_MONTH.end },
      { start: new Date(2026, 7, 1).getTime(), end: new Date(2026, 7, 31, 23, 59, 59, 999).getTime() },
    ]);
  });

  it('compares last week against the week before it rather than claiming last week twice', async () => {
    const { port: readPort, setSummary } = port();
    setSummary(LAST_WEEK.start, LAST_WEEK.end, { totalSpent: 30, expenseCount: 1 });

    const answer = await answerLocalQuestion(readPort, 'Compare last week to this week', NOW);

    expect(answer.status).toBe('answered');
    if (answer.status !== 'answered') return;
    expect(answer.text).toBe('Last Week you spent $30 across 1 expense. The Week Before had no recorded spending.');
    expect(answer.chart).toMatchObject({ data: [{ label: 'Last Week', value: 30 }, { label: 'The Week Before', value: 0 }] });
  });

  it('reports no data for a category breakdown or a recent list on an empty ledger', async () => {
    const { port: readPort } = port();

    await expect(answerLocalQuestion(readPort, 'Show my spending by category', NOW)).resolves.toEqual({ status: 'cannot_answer', reason: 'no_data' });
    await expect(answerLocalQuestion(readPort, 'Show my recent expenses', NOW)).resolves.toEqual({ status: 'cannot_answer', reason: 'no_data' });
  });

  it('formats amounts through the shared currency rule, using the stored currency', async () => {
    const { port: readPort, setSummary } = port({
      getSetting: async () => 'GBP',
    });
    setSummary(MONTH.start, MONTH.end, { totalSpent: 1250, expenseCount: 2 });

    const answer = await answerLocalQuestion(readPort, 'How much did I spend this month?', NOW);

    expect(answer.status === 'answered' && answer.text).toBe('This month you spent £1,250 across 2 expenses.');
  });

  it('makes no network request and reads no key on the answer path', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { port: readPort, calls, setSummary } = port();
    setSummary(MONTH.start, MONTH.end, { totalSpent: 10, expenseCount: 1 });

    await answerLocalQuestion(readPort, 'How much did I spend this month?', NOW);

    expect(fetchSpy).not.toHaveBeenCalled();
    // The port only ever receives settings reads, and the only key it asks for is the
    // currency. There is no secret accessor on the port, so a key read is impossible.
    expect(calls.settings).toEqual(['currency']);
  });
});
