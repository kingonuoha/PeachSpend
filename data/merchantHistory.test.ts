import { describe, expect, it } from 'vitest';
import {
  clampMerchantHistoryLimit, MERCHANT_HISTORY_DEFAULT_LIMIT, MERCHANT_HISTORY_MAX_LIMIT, rankMerchantHistory,
} from './merchantHistory';

const day = (offset: number) => new Date(2026, 8, 1 + offset, 12).getTime();

// Phase 21, Issue 6. The merchant dropdown is only useful if it is ordered by
// what the person actually uses and never shows the same shop twice under two
// spellings.
describe('merchant history ranking', () => {
  it('orders by usage count then by the most recent use', () => {
    const ranked = rankMerchantHistory([
      { name: 'Cafe', date: day(1) },
      { name: 'Market', date: day(2) },
      { name: 'Cafe', date: day(3) },
      { name: 'Rare', date: day(9) },
    ]);

    expect(ranked).toEqual(['Cafe', 'Rare', 'Market']);
  });

  it('deduplicates case and spacing and keeps the most recent spelling', () => {
    const ranked = rankMerchantHistory([
      { name: 'Cafe  Nero', date: day(1) },
      { name: 'cafe nero', date: day(2) },
      { name: 'CAFE NERO', date: day(3) },
      { name: 'Shoprite', date: day(4) },
    ]);

    // One entry for the three spellings, rendered with the newest one; Shoprite has
    // a single use but a later date, so it sorts after the three-use entry.
    expect(ranked).toEqual(['CAFE NERO', 'Shoprite']);
  });

  it('trims names and drops blank ones', () => {
    expect(rankMerchantHistory([
      { name: '  Cafe  ', date: day(1) },
      { name: '   ', date: day(2) },
      { name: '', date: day(3) },
    ])).toEqual(['Cafe']);
  });

  it('bounds the list and clamps an unusable limit', () => {
    const rows = Array.from({ length: 60 }, (_, index) => ({ name: `Shop ${index}`, date: day(index) }));

    expect(rankMerchantHistory(rows)).toHaveLength(MERCHANT_HISTORY_DEFAULT_LIMIT);
    expect(rankMerchantHistory(rows, 3)).toHaveLength(3);
    expect(rankMerchantHistory(rows, 10_000)).toHaveLength(60);
    expect(clampMerchantHistoryLimit(undefined)).toBe(MERCHANT_HISTORY_DEFAULT_LIMIT);
    expect(clampMerchantHistoryLimit(0)).toBe(1);
    expect(clampMerchantHistoryLimit(10_000)).toBe(MERCHANT_HISTORY_MAX_LIMIT);
    expect(clampMerchantHistoryLimit(Number.NaN)).toBe(MERCHANT_HISTORY_DEFAULT_LIMIT);
  });

  it('is stable for equal counts and dates, so the order cannot jump between opens', () => {
    const rows = [
      { name: 'Beta', date: day(1) },
      { name: 'Alpha', date: day(1) },
      { name: 'Gamma', date: day(1) },
    ];

    expect(rankMerchantHistory(rows)).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(rankMerchantHistory([...rows].reverse())).toEqual(['Alpha', 'Beta', 'Gamma']);
  });

  it('returns nothing for an empty history rather than a placeholder entry', () => {
    expect(rankMerchantHistory([])).toEqual([]);
    expect(rankMerchantHistory([{ name: '  ', date: day(0) }])).toEqual([]);
  });
});
