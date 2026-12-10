import { describe, expect, it } from 'vitest';

import { incomeDisplayName, merchantDisplayName, hasNoMerchant } from './displayName';

// Phase 21 M4 (Issue 6). Merchant and income source became optional, so every surface
// that renders one needs the same fallback. These pin the order of that fallback.
describe('display names for optional merchant and income source', () => {
  it('uses the stored name when there is one', () => {
    expect(merchantDisplayName('Whole Foods')).toBe('Whole Foods');
    expect(incomeDisplayName('Acme Payroll')).toBe('Acme Payroll');
  });

  it('trims the stored name rather than rendering padded whitespace', () => {
    expect(merchantDisplayName('  Corner Shop  ')).toBe('Corner Shop');
    expect(incomeDisplayName('\tClient\t')).toBe('Client');
  });

  it('falls back to the category title when the name is blank', () => {
    expect(merchantDisplayName('', 'Dining')).toBe('Dining');
    expect(merchantDisplayName('   ', 'Groceries')).toBe('Groceries');
    expect(merchantDisplayName(null, 'Transport')).toBe('Transport');
    expect(merchantDisplayName(undefined, 'Utilities')).toBe('Utilities');
    expect(incomeDisplayName('', 'Salary')).toBe('Salary');
  });

  it('states what the row is when neither a name nor a category is available', () => {
    expect(merchantDisplayName('')).toBe('Unnamed Expense');
    expect(merchantDisplayName(null, '   ')).toBe('Unnamed Expense');
    expect(incomeDisplayName(undefined)).toBe('Unnamed Income');
  });

  it('never invents a store name', () => {
    const rendered = merchantDisplayName('');
    expect(rendered).not.toBe('Unknown');
    expect(rendered).not.toBe('N/A');
    expect(rendered).not.toMatch(/\d/);
  });

  it('reports whether an entry has its own merchant', () => {
    expect(hasNoMerchant('')).toBe(true);
    expect(hasNoMerchant('   ')).toBe(true);
    expect(hasNoMerchant(undefined)).toBe(true);
    expect(hasNoMerchant(null)).toBe(true);
    expect(hasNoMerchant('Cafe')).toBe(false);
  });
});
