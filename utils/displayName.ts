// Phase 21 M4 (Issue 6). Merchant and income source became optional, so every place
// that renders one needs the same honest fallback instead of a blank line.
//
// The order is deliberate: the stored name when there is one, then the category the
// entry really has, then a plain description of what the row is. Nothing here invents
// a store name, and nothing reads a currency or an amount.

export const UNNAMED_EXPENSE_LABEL = 'Unnamed Expense';
export const UNNAMED_INCOME_LABEL = 'Unnamed Income';

function firstNonEmpty(values: readonly (string | null | undefined)[]): string | null {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

/**
 * What to show where a merchant name would go. Falls back to the category title, then
 * to a plain label, so an optional-merchant expense never renders an empty row.
 */
export function merchantDisplayName(
  merchant: string | null | undefined,
  categoryTitle?: string | null,
): string {
  return firstNonEmpty([merchant, categoryTitle]) ?? UNNAMED_EXPENSE_LABEL;
}

/** The income equivalent of {@link merchantDisplayName}. */
export function incomeDisplayName(
  sourceName: string | null | undefined,
  categoryTitle?: string | null,
): string {
  return firstNonEmpty([sourceName, categoryTitle]) ?? UNNAMED_INCOME_LABEL;
}

/** True when the entry has no stored merchant or source of its own. */
export function hasNoMerchant(merchant: string | null | undefined): boolean {
  return !merchant?.trim();
}
