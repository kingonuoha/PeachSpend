export type ConfirmationNotificationKind = 'expense' | 'income';

export type ExpenseNotificationEntry = {
  merchant: string;
  amount: string;
  kind?: ConfirmationNotificationKind;
};

// Pure visibility interpretation, title resolution, and body construction for
// expense and income confirmation notifications. Kept free of native imports so
// it is unit testable and so the prices_visible rule has exactly one
// definition, read once by the service.

export function isAmountVisible(settingValue: string | null): boolean {
  return settingValue !== 'false';
}

export async function resolveAmountVisibility(
  readSetting: () => Promise<string | null>
): Promise<boolean> {
  try {
    return isAmountVisible(await readSetting());
  } catch {
    // Fail closed: if the setting cannot be read, never include an amount.
    return false;
  }
}

export function buildConfirmationNotificationTitle(batch: ExpenseNotificationEntry[]): string {
  if (batch.length === 0) return 'Expense Recorded';
  const allIncome = batch.every(item => item.kind === 'income');
  if (allIncome) {
    return batch.length === 1 ? 'Income Recorded' : `${batch.length} Incomes Recorded`;
  }
  const allExpense = batch.every(item => (item.kind ?? 'expense') === 'expense');
  if (allExpense) {
    return batch.length === 1 ? 'Expense Recorded' : `${batch.length} Expenses Recorded`;
  }
  return `${batch.length} Transactions Recorded`;
}

export function buildExpenseNotificationBody(
  batch: ExpenseNotificationEntry[],
  amountsVisible: boolean
): string {
  return batch
    .map(item => (amountsVisible ? `${item.merchant} - ${item.amount}` : item.merchant))
    .join('\n');
}
