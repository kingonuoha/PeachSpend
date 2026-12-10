// Historical merchant and income-source ranking (Phase 21, Issue 6).
//
// The merchant dropdown is backed by what the ledger actually holds. A name is
// trimmed, empty names are dropped, and names that differ only by case or by
// repeated internal spaces are one entry: "Cafe", "cafe" and "CAFE " are the same
// shop. The surviving spelling is the most recent one the user actually typed.
//
// Order: usage count first, then the most recent use, then the name, so the list
// is stable for equal counts and a tie can never reorder between opens.

export const MERCHANT_HISTORY_DEFAULT_LIMIT = 40;
export const MERCHANT_HISTORY_MAX_LIMIT = 200;

export interface MerchantHistoryRow {
  name: string;
  date: number;
}

interface RankedName {
  name: string;
  count: number;
  lastDate: number;
}

function historyKey(name: string): string {
  return name.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
}

export function clampMerchantHistoryLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return MERCHANT_HISTORY_DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MERCHANT_HISTORY_MAX_LIMIT);
}

export function rankMerchantHistory(rows: readonly MerchantHistoryRow[], limit?: number): string[] {
  const ranked = new Map<string, RankedName>();
  for (const row of rows) {
    const name = row.name.trim();
    if (!name) continue;
    const key = historyKey(name);
    const existing = ranked.get(key);
    if (!existing) {
      ranked.set(key, { name, count: 1, lastDate: row.date });
      continue;
    }
    existing.count += 1;
    if (row.date > existing.lastDate) {
      existing.lastDate = row.date;
      existing.name = name;
    }
  }
  return [...ranked.values()]
    .sort((a, b) => b.count - a.count || b.lastDate - a.lastDate || a.name.localeCompare(b.name))
    .slice(0, clampMerchantHistoryLimit(limit))
    .map(entry => entry.name);
}
