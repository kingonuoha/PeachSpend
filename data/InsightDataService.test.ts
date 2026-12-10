import { describe, expect, it, vi } from 'vitest';
import type { AiProviderClient } from '../ai/contracts';
import type { Expense, Income } from '../types/database';
import type { InsightDataSource, InsightTimeframe } from './InsightContracts';
import {
  buildInsightNarrative, dismissInsightDigest, formatTimeframePromptLabel, generateInsightDigest,
  generatingInsightDigest, InsightDataService, resolveInsightPeriod, resolvePreviousInsightPeriod,
} from './InsightDataService';

const expense = (id: string, amount: number, date: number, category = 'dining', currency = 'CAD'): Expense => ({
  id, merchant: id, amount, currency, category, scanned: 0, date, created_at: date,
});

const income = (amount: number, date: number, currency = 'CAD'): Income => ({
  id: `income-${date}`, source: 'Employer', amount, currency, category: 'salary', date, created_at: date,
});

function source(expenses: Expense[], incomes: Income[] = [], settings: Record<string, string> = {}): InsightDataSource {
  return {
    getExpenses: vi.fn(async () => expenses),
    getIncomesForPeriod: vi.fn(async (start: number, end: number) => incomes.filter(item => item.date >= start && item.date <= end)),
    getSetting: vi.fn(async key => settings[key] ?? null),
  };
}

const clientReturning = (text: string): AiProviderClient => ({ provider: 'gemini', generate: vi.fn(async () => ({ text, provider: 'gemini' as const, model: 'm' })) });

describe('insight period resolution', () => {
  const wednesday = new Date(2026, 8, 16, 12).getTime();

  it('resolves week, month, all, and custom periods', () => {
    expect(resolveInsightPeriod({ timeframe: 'week' }, wednesday)).toEqual({
      start: new Date(2026, 8, 14).getTime(),
      end: new Date(2026, 8, 20, 23, 59, 59, 999).getTime(),
    });
    expect(resolveInsightPeriod({ timeframe: 'month' }, wednesday)).toEqual({
      start: new Date(2026, 8, 1).getTime(),
      end: new Date(2026, 8, 30, 23, 59, 59, 999).getTime(),
    });
    const all = resolveInsightPeriod({ timeframe: 'all' }, wednesday, new Date(2025, 0, 5).getTime());
    expect(all.start).toBe(new Date(2025, 0, 5).getTime());
    expect(all.end).toBe(wednesday);
    expect(resolveInsightPeriod({ timeframe: 'custom', customStart: 100, customEnd: 200 }, wednesday)).toEqual({ start: 100, end: 200 });
  });

  it('resolves the two week durations as Monday through Sunday calendar weeks', () => {
    // 16 September 2026 is a Wednesday, so the current week is Monday 14 to
    // Sunday 20 and the previous week is Monday 7 to Sunday 13.
    expect(resolveInsightPeriod({ timeframe: 'last_week' }, wednesday)).toEqual({
      start: new Date(2026, 8, 7).getTime(),
      end: new Date(2026, 8, 13, 23, 59, 59, 999).getTime(),
    });
    // A Sunday belongs to the week that started six days earlier, not to the week
    // that starts the next day.
    const sunday = new Date(2026, 8, 20, 23).getTime();
    expect(resolveInsightPeriod({ timeframe: 'week' }, sunday)).toEqual(resolveInsightPeriod({ timeframe: 'week' }, wednesday));
    expect(resolveInsightPeriod({ timeframe: 'last_week' }, sunday)).toEqual(resolveInsightPeriod({ timeframe: 'last_week' }, wednesday));
    const monday = new Date(2026, 8, 14, 0, 0, 0).getTime();
    expect(resolveInsightPeriod({ timeframe: 'week' }, monday).start).toBe(monday);
  });

  it('resolves the two month durations, including the January to December boundary', () => {
    expect(resolveInsightPeriod({ timeframe: 'last_month' }, wednesday)).toEqual({
      start: new Date(2026, 7, 1).getTime(),
      end: new Date(2026, 7, 31, 23, 59, 59, 999).getTime(),
    });
    const january = new Date(2026, 0, 15, 9).getTime();
    expect(resolveInsightPeriod({ timeframe: 'last_month' }, january)).toEqual({
      start: new Date(2025, 11, 1).getTime(),
      end: new Date(2025, 11, 31, 23, 59, 59, 999).getTime(),
    });
    // February ends on the 28th in 2026, so the month end is read from the calendar
    // rather than assumed to be a fixed day.
    expect(resolveInsightPeriod({ timeframe: 'month' }, new Date(2026, 1, 5).getTime()).end)
      .toBe(new Date(2026, 1, 28, 23, 59, 59, 999).getTime());
  });

  it('resolves the two quarter durations, including the Q1 to Q4 boundary', () => {
    expect(resolveInsightPeriod({ timeframe: 'this_quarter' }, wednesday)).toEqual({
      start: new Date(2026, 6, 1).getTime(),
      end: new Date(2026, 8, 30, 23, 59, 59, 999).getTime(),
    });
    expect(resolveInsightPeriod({ timeframe: 'last_quarter' }, wednesday)).toEqual({
      start: new Date(2026, 3, 1).getTime(),
      end: new Date(2026, 5, 30, 23, 59, 59, 999).getTime(),
    });
    const q1 = new Date(2026, 1, 10).getTime();
    expect(resolveInsightPeriod({ timeframe: 'this_quarter' }, q1)).toEqual({
      start: new Date(2026, 0, 1).getTime(),
      end: new Date(2026, 2, 31, 23, 59, 59, 999).getTime(),
    });
    expect(resolveInsightPeriod({ timeframe: 'last_quarter' }, q1)).toEqual({
      start: new Date(2025, 9, 1).getTime(),
      end: new Date(2025, 11, 31, 23, 59, 59, 999).getTime(),
    });
    // December is Q4, so its previous quarter is July to September of the same year.
    expect(resolveInsightPeriod({ timeframe: 'last_quarter' }, new Date(2026, 11, 31).getTime())).toEqual({
      start: new Date(2026, 6, 1).getTime(),
      end: new Date(2026, 8, 30, 23, 59, 59, 999).getTime(),
    });
  });

  it('falls back to the current month for an invalid custom range', () => {
    expect(resolveInsightPeriod({ timeframe: 'custom', customStart: 500, customEnd: 100 }, wednesday)).toEqual(resolveInsightPeriod({ timeframe: 'month' }, wednesday));
  });

  it('compares each calendar unit against the calendar-previous unit', () => {
    const week = resolveInsightPeriod({ timeframe: 'week' }, wednesday);
    expect(resolvePreviousInsightPeriod({ timeframe: 'week' }, week)).toEqual({
      start: new Date(2026, 8, 7).getTime(),
      end: new Date(2026, 8, 13, 23, 59, 59, 999).getTime(),
    });
    const lastWeek = resolveInsightPeriod({ timeframe: 'last_week' }, wednesday);
    expect(resolvePreviousInsightPeriod({ timeframe: 'last_week' }, lastWeek)).toEqual({
      start: new Date(2026, 7, 31).getTime(),
      end: new Date(2026, 8, 6, 23, 59, 59, 999).getTime(),
    });
    const lastMonth = resolveInsightPeriod({ timeframe: 'last_month' }, new Date(2026, 0, 15).getTime());
    expect(resolvePreviousInsightPeriod({ timeframe: 'last_month' }, lastMonth)).toEqual({
      start: new Date(2025, 10, 1).getTime(),
      end: new Date(2025, 10, 30, 23, 59, 59, 999).getTime(),
    });
    const thisQuarter = resolveInsightPeriod({ timeframe: 'this_quarter' }, new Date(2026, 1, 10).getTime());
    expect(resolvePreviousInsightPeriod({ timeframe: 'this_quarter' }, thisQuarter)).toEqual({
      start: new Date(2025, 9, 1).getTime(),
      end: new Date(2025, 11, 31, 23, 59, 59, 999).getTime(),
    });
    // Custom and all keep the equal-length preceding window, which is the only
    // honest comparison for an arbitrary range.
    const custom = { start: 1000, end: 1999 };
    expect(resolvePreviousInsightPeriod({ timeframe: 'custom' }, custom)).toEqual({ start: 1000 - 1000, end: 999 });
  });
});

describe('timeframe prompt label', () => {
  it('names every duration without leaking a snake_case key into prompt text', () => {
    const timeframes: InsightTimeframe[] = ['week', 'last_week', 'month', 'last_month', 'this_quarter', 'last_quarter', 'all', 'custom'];
    const labels = timeframes.map(formatTimeframePromptLabel);

    expect(labels).toEqual(['this week', 'last week', 'this month', 'last month', 'this quarter', 'last quarter', 'all time', 'the custom range']);
    expect(new Set(labels).size).toBe(timeframes.length);
    for (const label of labels) {
      expect(label).not.toContain('_');
      expect(label.trim()).toBe(label);
      expect(label.length).toBeGreaterThan(0);
    }
  });

  it('is the label the digest prompt carries, never the stored timeframe key', async () => {
    const prompts: string[] = [];
    const client: AiProviderClient = {
      provider: 'gemini',
      generate: vi.fn(async request => {
        prompts.push(request.prompt);
        return { text: 'Short summary.', provider: 'gemini' as const, model: 'm' };
      }),
    };
    const service = new InsightDataService(source([expense('a', 20, new Date(2026, 8, 15).getTime())], [], { currency: 'CAD' }));
    const snapshot = await service.getSnapshot({ timeframe: 'last_quarter' }, new Date(2026, 8, 16, 12).getTime());

    await generateInsightDigest(snapshot, { isConnected: true, provider: 'gemini', apiKey: 'k', model: 'm', client });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('for last quarter');
    expect(prompts[0]).not.toContain('last_quarter');
  });
});

describe('insight narrative', () => {
  it('produces a comparative statement from real data', () => {
    const narrative = buildInsightNarrative(120, 100, 4, 'CAD');
    expect(narrative.direction).toBe('up');
    expect(narrative.narrativeText).toContain('higher');
  });

  it('always produces a real statement even with no previous period', () => {
    const narrative = buildInsightNarrative(120, 0, 4, 'CAD');
    expect(narrative.direction).toBe('no_previous_data');
    expect(narrative.narrativeText).toContain('4 transactions');
  });
});

describe('InsightDataService snapshot', () => {
  it('computes real previous-period comparison, categories, and income vs expense totals', async () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const current = [expense('a', 60, new Date(2026, 8, 15).getTime(), 'dining'), expense('b', 40, new Date(2026, 8, 16).getTime(), 'transport')];
    const previous = [expense('c', 50, new Date(2026, 8, 9).getTime(), 'dining')];
    const service = new InsightDataService(source([...current, ...previous], [income(500, new Date(2026, 8, 15).getTime())], { currency: 'CAD' }));

    const snapshot = await service.getSnapshot({ timeframe: 'week' }, now);
    expect(snapshot.state).toBe('ready');
    expect(snapshot.totalSpent).toBe(100);
    expect(snapshot.totalIncome).toBe(500);
    expect(snapshot.netBalance).toBe(400);
    expect(snapshot.insight.previousTotal).toBe(50);
    expect(snapshot.insight.direction).toBe('up');
    expect(snapshot.insight.narrativeText).toBeTruthy();
    expect(snapshot.categories.map(category => category.category)).toEqual(['dining', 'transport']);
  });

  it('returns an honest empty state with a real zero narrative', async () => {
    const snapshot = await new InsightDataService(source([])).getSnapshot({ timeframe: 'month' }, Date.now());
    expect(snapshot.state).toBe('empty');
    expect(snapshot.insight.narrativeText).toBeTruthy();
  });

  it('reports offline and failure without fabricating a narrative', async () => {
    const offlineSource: InsightDataSource = { ...source([]), getExpenses: vi.fn(async () => { throw new TypeError('offline'); }) };
    const offline = await new InsightDataService(offlineSource).getSnapshot({ timeframe: 'month' });
    expect(offline.state).toBe('offline');
    expect(offline.refresh).toMatchObject({ status: 'failed', errorCode: 'offline' });
    expect(offline.insight.narrativeText).toBeNull();

    const failureSource: InsightDataSource = { ...source([]), getExpenses: vi.fn(async () => { throw new Error('db'); }) };
    const failure = await new InsightDataService(failureSource).getSnapshot({ timeframe: 'month' });
    expect(failure.state).toBe('failure');
    expect(failure.insight.narrativeText).toBeNull();
  });
});

// F-06. The screen loads the ledger once and hands the same list to the insight
// snapshot, so the transaction rows the screen renders and the figures the snapshot
// computes cannot come from two different reads of the table.
describe('InsightDataService shared expense list (F-06)', () => {
  it('uses the caller list without reading the ledger again', async () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const rows = [expense('a', 60, new Date(2026, 8, 15).getTime())];
    const getExpenses = vi.fn(async () => rows);
    const service = new InsightDataService({ ...source(rows, [], { currency: 'CAD' }), getExpenses });

    const snapshot = await service.getSnapshot({ timeframe: 'week' }, now, rows);

    expect(getExpenses).not.toHaveBeenCalled();
    expect(snapshot.transactionCount).toBe(1);
    expect(snapshot.totalSpent).toBe(60);
    expect(snapshot.state).toBe('ready');
  });

  it('reads the ledger when the caller has no list', async () => {
    const now = new Date(2026, 8, 16, 12).getTime();
    const rows = [expense('a', 60, new Date(2026, 8, 15).getTime())];
    const getExpenses = vi.fn(async () => rows);
    const service = new InsightDataService({ ...source(rows, [], { currency: 'CAD' }), getExpenses });

    const snapshot = await service.getSnapshot({ timeframe: 'week' }, now);

    expect(getExpenses).toHaveBeenCalledTimes(1);
    expect(snapshot.totalSpent).toBe(60);
  });
});

describe('insight digest boundary', () => {
  const buildSnapshot = () => new InsightDataService(source([expense('a', 20, Date.now())], [], { currency: 'CAD' })).getSnapshot({ timeframe: 'week' }, Date.now());

  it('exposes generating and dismissed states', async () => {
    const snapshot = await buildSnapshot();
    const generating = generatingInsightDigest(snapshot.insight.narrativeText ?? '');
    expect(generating.status).toBe('generating');
    const dismissed = dismissInsightDigest({ ...generating, status: 'available', text: 'x', generatedAt: 1 });
    expect(dismissed.status).toBe('dismissed');
  });

  it('returns offline and missing-key outcomes while keeping the local text', async () => {
    const snapshot = await buildSnapshot();
    const offline = await generateInsightDigest(snapshot, { isConnected: false, provider: 'gemini', apiKey: 'k', model: 'm', client: clientReturning('ai') });
    expect(offline).toMatchObject({ status: 'unavailable', errorCode: 'offline', text: null });
    expect(offline.localText).toBe(snapshot.insight.narrativeText);
    const missing = await generateInsightDigest(snapshot, { isConnected: true, provider: 'openrouter', apiKey: null, model: 'm', client: clientReturning('ai') });
    expect(missing).toMatchObject({ status: 'unavailable', errorCode: 'missing_key' });
  });

  it('returns provider text on success and a typed failure otherwise', async () => {
    const snapshot = await buildSnapshot();
    const available = await generateInsightDigest(snapshot, { isConnected: true, provider: 'gemini', apiKey: 'k', model: 'm', client: clientReturning('Short summary.') });
    expect(available).toMatchObject({ status: 'available', text: 'Short summary.' });

    const failing: AiProviderClient = { provider: 'openrouter', generate: vi.fn(async () => { throw new TypeError('offline'); }) };
    const failed = await generateInsightDigest(snapshot, { isConnected: true, provider: 'openrouter', apiKey: 'k', model: 'm', client: failing });
    expect(failed).toMatchObject({ status: 'unavailable', errorCode: 'offline' });
    expect(failed.localText).toBe(snapshot.insight.narrativeText);
  });
});
