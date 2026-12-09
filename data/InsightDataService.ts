import { normalizeAiError } from '../ai/contracts';
import type { Expense } from '../types/database';
import { formatCurrency, resolveDisplayCurrency } from '../utils/currency';
import { resolvePreviousTimeframePeriod, resolveTimeframePeriod } from './calendarPeriods';
import { normalizeCurrencyTotal } from './currencyNormalization';
import { buildCategories, buildComparativeInsight } from './HomeDataService';
import type { HomeComparativeInsight, HomePeriod } from './HomeContracts';
import type {
  InsightComparativeNarrative, InsightDataSource, InsightDigest, InsightDigestContext,
  InsightsSnapshot, InsightTimeframe, InsightTimeframeQuery,
} from './InsightContracts';

function pluralize(count: number, singular: string): string {
  return count === 1 ? singular : `${singular}s`;
}

// The period resolution itself lives in calendarPeriods.ts so Insights, the
// Spending Recap and the Chat local answers share one boundary rule. These two
// wrappers keep the Insight query shape out of that module.
export function resolveInsightPeriod(query: InsightTimeframeQuery, now: number, earliestExpenseDate?: number): HomePeriod {
  return resolveTimeframePeriod(query.timeframe, query.customStart, query.customEnd, now, earliestExpenseDate);
}

export function resolvePreviousInsightPeriod(query: InsightTimeframeQuery, period: HomePeriod): HomePeriod {
  return resolvePreviousTimeframePeriod(query.timeframe, period);
}

// The label an AI prompt may use. A raw timeframe key such as `last_week` or
// `this_quarter` is a storage detail, so it never reaches provider text.
const TIMEFRAME_PROMPT_LABELS: Record<InsightTimeframe, string> = {
  week: 'this week',
  last_week: 'last week',
  month: 'this month',
  last_month: 'last month',
  this_quarter: 'this quarter',
  last_quarter: 'last quarter',
  all: 'all time',
  custom: 'the custom range',
};

export function formatTimeframePromptLabel(timeframe: InsightTimeframe): string {
  return TIMEFRAME_PROMPT_LABELS[timeframe] ?? TIMEFRAME_PROMPT_LABELS.month;
}

// Wraps the shared comparison helper and guarantees a real statement whenever
// there is real data. When there is no previous period, the fallback describes
// the current period factually instead of leaving the block empty.
export function buildInsightNarrative(
  currentTotal: number,
  previousTotal: number,
  transactionCount: number,
  currency: string,
): InsightComparativeNarrative {
  const base: HomeComparativeInsight = buildComparativeInsight(currentTotal, previousTotal);
  const narrativeText = base.localText
    ?? `You tracked ${transactionCount} ${pluralize(transactionCount, 'transaction')} totalling ${formatCurrency(currentTotal, currency)} in this period.`;
  return { ...base, narrativeText };
}

function emptyInsight(): InsightComparativeNarrative {
  return { ...buildComparativeInsight(0, 0), narrativeText: null };
}

export class InsightDataService {
  constructor(private readonly source: InsightDataSource) {}

  async getSnapshot(query: InsightTimeframeQuery, now = Date.now(), cachedExpenses?: Expense[]): Promise<InsightsSnapshot> {
    let userCurrency: string | null = null;
    try {
      const [expenses, currency, rates] = await Promise.all([
        cachedExpenses ? Promise.resolve(cachedExpenses) : this.source.getExpenses(),
        this.source.getSetting('currency'),
        this.source.getSetting('conversion_rates'),
      ]);
      userCurrency = currency;
      const earliest = expenses.reduce<number | undefined>(
        (min, expense) => (min === undefined || expense.date < min ? expense.date : min),
        undefined,
      );
      const period = resolveInsightPeriod(query, now, earliest);
      const previousPeriod = resolvePreviousInsightPeriod(query, period);
      const current = expenses.filter(expense => expense.date >= period.start && expense.date <= period.end);
      const previous = expenses.filter(expense => expense.date >= previousPeriod.start && expense.date <= previousPeriod.end);
      const displayCurrency = resolveDisplayCurrency(currency, current[0]?.currency);
      const spent = normalizeCurrencyTotal(current.map(expense => ({ amount: expense.amount, currency: expense.currency })), displayCurrency, rates);
      const incomes = await this.source.getIncomesForPeriod(period.start, period.end);
      const earned = normalizeCurrencyTotal(incomes.map(income => ({ amount: income.amount, currency: income.currency })), displayCurrency, rates);
      const previousTotal = normalizeCurrencyTotal(previous.map(expense => ({ amount: expense.amount, currency: expense.currency })), displayCurrency, rates).total;
      const missingRates = [...new Set([...spent.missingRates, ...earned.missingRates])];
      return {
        state: expenses.length === 0 ? 'empty' : 'ready',
        timeframe: query.timeframe,
        period,
        previousPeriod,
        totalSpent: spent.total,
        totalIncome: earned.total,
        netBalance: earned.total - spent.total,
        transactionCount: current.length,
        currency: displayCurrency,
        categories: buildCategories(current, displayCurrency, rates),
        insight: buildInsightNarrative(spent.total, previousTotal, current.length, displayCurrency),
        normalization: { complete: missingRates.length === 0, missingRates },
        generatedAt: now,
        refresh: { status: 'idle' },
      };
    } catch (error) {
      const isOffline = error instanceof TypeError;
      return {
        state: isOffline ? 'offline' : 'failure',
        timeframe: query.timeframe,
        period: { start: now, end: now },
        previousPeriod: { start: now, end: now },
        totalSpent: 0,
        totalIncome: 0,
        netBalance: 0,
        transactionCount: 0,
        currency: resolveDisplayCurrency(userCurrency),
        categories: [],
        insight: emptyInsight(),
        normalization: { complete: false, missingRates: [] },
        generatedAt: now,
        refresh: { status: 'failed', errorCode: isOffline ? 'offline' : 'failure' },
      };
    }
  }
}

export function generatingInsightDigest(localText: string): InsightDigest {
  return { status: 'generating', text: null, localText, generatedAt: null, retryable: false };
}

export function dismissInsightDigest(digest: InsightDigest): InsightDigest {
  return { ...digest, status: 'dismissed' };
}

// Generation boundary for the FR-03.2 digest. Offline and missing-key are
// explicit typed outcomes, and a provider failure keeps the local text so the
// card degrades to a real local summary instead of disappearing.
export async function generateInsightDigest(
  snapshot: InsightsSnapshot,
  context: InsightDigestContext,
): Promise<InsightDigest> {
  const localText = snapshot.insight.narrativeText ?? '';
  if (!context.isConnected) {
    return { status: 'unavailable', text: null, localText, generatedAt: null, errorCode: 'offline', retryable: true };
  }
  if (!context.apiKey) {
    return { status: 'unavailable', text: null, localText, generatedAt: null, errorCode: 'missing_key', retryable: false };
  }
  try {
    const prompt = [
      `Write one short, non-judgmental sentence about spending for ${formatTimeframePromptLabel(snapshot.timeframe)}.`,
      `Total spent: ${snapshot.totalSpent} ${snapshot.currency}.`,
      `Total earned: ${snapshot.totalIncome} ${snapshot.currency}.`,
      'Do not invent any number, category, or date that is not listed. Return only the sentence.',
    ].join(' ');
    const response = await context.client.generate({ feature: 'narrative_insight', model: context.model, prompt }, context.apiKey);
    const text = response.text.trim();
    if (!text) return { status: 'unavailable', text: null, localText, generatedAt: null, errorCode: 'invalid_response', retryable: true };
    return { status: 'available', text, localText, generatedAt: Date.now(), retryable: false };
  } catch (error) {
    const normalized = normalizeAiError(error, context.provider);
    return { status: 'unavailable', text: null, localText, generatedAt: null, errorCode: normalized.code, retryable: normalized.retryable };
  }
}
