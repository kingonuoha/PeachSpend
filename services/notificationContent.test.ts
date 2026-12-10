import { describe, expect, it, vi } from 'vitest';
import {
  buildConfirmationNotificationTitle,
  buildExpenseNotificationBody,
  isAmountVisible,
  resolveAmountVisibility,
} from './notificationContent';

describe('notification amount visibility', () => {
  it('treats the prices_visible false value as hidden and everything else as visible', () => {
    expect(isAmountVisible('false')).toBe(false);
    expect(isAmountVisible('true')).toBe(true);
    expect(isAmountVisible(null)).toBe(true);
  });

  it('resolves visibility through the injected settings reader', async () => {
    await expect(resolveAmountVisibility(vi.fn(async () => 'false'))).resolves.toBe(false);
    await expect(resolveAmountVisibility(vi.fn(async () => 'true'))).resolves.toBe(true);
    await expect(resolveAmountVisibility(vi.fn(async () => null))).resolves.toBe(true);
  });

  it('fails closed and hides the amount when the settings reader rejects', async () => {
    const reader = vi.fn(async () => {
      throw new Error('settings unavailable');
    });

    await expect(resolveAmountVisibility(reader)).resolves.toBe(false);
  });
});

describe('expense notification body', () => {
  const single = [{ merchant: 'Coffee Shop', amount: 'NGN 1,200.00' }];
  const batch = [
    { merchant: 'Cafe One', amount: 'NGN 10.00' },
    { merchant: 'Cafe Two', amount: 'NGN 20.00' },
  ];

  it('includes the amount when visible', () => {
    expect(buildExpenseNotificationBody(single, true)).toBe('Coffee Shop - NGN 1,200.00');
  });

  it('omits the amount from a single entry when hidden', () => {
    const body = buildExpenseNotificationBody(single, false);
    expect(body).toBe('Coffee Shop');
    expect(body).not.toContain('1,200.00');
  });

  it('omits every amount from a batch when hidden while keeping each merchant', () => {
    const body = buildExpenseNotificationBody(batch, false);
    expect(body).toBe('Cafe One\nCafe Two');
    expect(body).not.toContain('10.00');
    expect(body).not.toContain('20.00');
  });

  it('respects hidden amounts for income notification entries', () => {
    const incomeBatch = [{ merchant: 'Acme Payroll', amount: 'NGN 500.00', kind: 'income' as const }];
    expect(buildExpenseNotificationBody(incomeBatch, true)).toBe('Acme Payroll - NGN 500.00');
    expect(buildExpenseNotificationBody(incomeBatch, false)).toBe('Acme Payroll');
  });
});

describe('confirmation notification title (Phase 20 M3)', () => {
  it('returns Expense Recorded and N Expenses Recorded for expense-only batches', () => {
    expect(buildConfirmationNotificationTitle([{ merchant: 'Corner Market', amount: 'NGN 250' }])).toBe('Expense Recorded');
    expect(
      buildConfirmationNotificationTitle([
        { merchant: 'Corner Market', amount: 'NGN 250', kind: 'expense' },
        { merchant: 'Metro Transit', amount: 'NGN 400', kind: 'expense' },
      ]),
    ).toBe('2 Expenses Recorded');
  });

  it('returns Income Recorded and N Incomes Recorded for income-only batches', () => {
    expect(
      buildConfirmationNotificationTitle([{ merchant: 'Acme Payroll', amount: 'NGN 500', kind: 'income' }]),
    ).toBe('Income Recorded');
    expect(
      buildConfirmationNotificationTitle([
        { merchant: 'Acme Payroll', amount: 'NGN 500', kind: 'income' },
        { merchant: 'Design Retainer', amount: 'NGN 1,500', kind: 'income' },
      ]),
    ).toBe('2 Incomes Recorded');
  });

  it('returns N Transactions Recorded for mixed expense and income batches', () => {
    expect(
      buildConfirmationNotificationTitle([
        { merchant: 'Corner Market', amount: 'NGN 250', kind: 'expense' },
        { merchant: 'Acme Payroll', amount: 'NGN 500', kind: 'income' },
      ]),
    ).toBe('2 Transactions Recorded');
    expect(
      buildConfirmationNotificationTitle([
        { merchant: 'Corner Market', amount: 'NGN 250', kind: 'expense' },
        { merchant: 'Acme Payroll', amount: 'NGN 500', kind: 'income' },
        { merchant: 'Metro Transit', amount: 'NGN 300', kind: 'expense' },
      ]),
    ).toBe('3 Transactions Recorded');
  });
});
