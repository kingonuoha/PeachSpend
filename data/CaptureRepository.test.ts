import { describe, expect, it, vi } from 'vitest';
import { SqliteCaptureRepository } from './CaptureRepository';
import type { Expense } from '../types/database';
import type { CaptureCandidate } from './contracts';
import { computeNextDueDate } from './RecurringDataService';

const existingExpense: Expense = {
  id: 'existing',
  merchant: 'Cafe',
  amount: 12.5,
  currency: 'USD',
  category: 'dining',
  scanned: 1,
  date: 1_700_000_000_000,
  created_at: 1_700_100_000_000,
};

describe('SqliteCaptureRepository duplicate detection', () => {
  it('checks every candidate in a receipt batch', async () => {
    const getAllAsync = vi.fn().mockResolvedValue([]);
    const repository = new SqliteCaptureRepository({ getAllAsync } as never);
    const candidates: CaptureCandidate[] = [
      { merchant: 'Cafe', amount: 12.5, currency: 'USD', category: 'dining', date: existingExpense.date, source: 'ocr' },
      { merchant: 'Market', amount: 30, currency: 'USD', category: 'shopping', date: existingExpense.date, source: 'ocr' },
    ];

    await expect(repository.findBatchDuplicates(candidates)).resolves.toEqual([]);
    expect(getAllAsync).toHaveBeenCalledTimes(candidates.length);
  });

  it('compares candidate date with transaction date, not created_at', async () => {
    const getFirstAsync = vi.fn().mockResolvedValue(existingExpense);
    const repository = new SqliteCaptureRepository({ getFirstAsync } as never);

    await expect(repository.findDuplicate({ merchant: 'Cafe', amount: 12.5, date: existingExpense.date })).resolves.toEqual({
      existing: existingExpense,
      reason: 'merchant_amount_24h',
    });

    const [query, params] = getFirstAsync.mock.calls[0] as [string, unknown[]];
    expect(query).toContain('date BETWEEN ? AND ?');
    expect(query).not.toContain('created_at BETWEEN');
    expect(params).toEqual(['Cafe', 12.5, existingExpense.date - 86400000, existingExpense.date + 86400000]);
    expect(params.slice(1).every(value => typeof value === 'number')).toBe(true);
  });

  it('rolls back explicit repository transactions after operation failure', async () => {
    const execAsync = vi.fn().mockResolvedValue(undefined);
    const repository = new SqliteCaptureRepository({ execAsync } as never);

    await expect(repository.withTransaction(async () => { throw new Error('write_failed'); })).rejects.toThrow('write_failed');
    expect(execAsync.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
  });
});

// BUG-09-17a. The merchant is the duplicate identity. A merchantless candidate
// has no identity to compare, so it is not duplicate matched at all rather than
// matched on amount alone, which would make two unrelated merchantless purchases
// of the same amount on the same day duplicates of each other.
describe('BUG-09-17a, duplicate identity for a merchantless capture', () => {
  const merchantlessProduct: CaptureCandidate = {
    merchant: '', amount: 4.5, currency: 'USD', category: 'shopping', date: existingExpense.date, source: 'ocr', note: 'Sparkling water',
  };

  it('does not match a merchantless candidate against stored rows', async () => {
    const getFirstAsync = vi.fn().mockResolvedValue(existingExpense);
    const repository = new SqliteCaptureRepository({ getFirstAsync } as never);

    await expect(repository.findDuplicate({ merchant: '', amount: 4.5, date: existingExpense.date })).resolves.toBeNull();
    expect(getFirstAsync).not.toHaveBeenCalled();
  });

  it('does not match two unrelated merchantless candidates in one batch, even with the same amount and day', async () => {
    const getAllAsync = vi.fn().mockResolvedValue([{ ...existingExpense, merchant: '' }]);
    const repository = new SqliteCaptureRepository({ getAllAsync } as never);

    await expect(repository.findBatchDuplicates([merchantlessProduct, { ...merchantlessProduct, note: 'Hand soap' }])).resolves.toEqual([]);
    expect(getAllAsync).not.toHaveBeenCalled();
  });

  it('keeps merchant matching for a candidate that has a merchant', async () => {
    const getAllAsync = vi.fn().mockResolvedValue([existingExpense]);
    const repository = new SqliteCaptureRepository({ getAllAsync } as never);
    const merchantful: CaptureCandidate = { merchant: 'Cafe', amount: 12.5, currency: 'USD', category: 'dining', date: existingExpense.date, source: 'ocr' };

    await expect(repository.findBatchDuplicates([merchantful])).resolves.toEqual([
      { candidateIndex: 0, match: { existing: existingExpense, reason: 'merchant_amount_24h' } },
    ]);
    expect(getAllAsync).toHaveBeenCalledTimes(1);
  });

  it('does not match two merchantless candidates in one batch when neither has a note either', async () => {
    const getAllAsync = vi.fn().mockResolvedValue([]);
    const repository = new SqliteCaptureRepository({ getAllAsync } as never);
    const bare = { ...merchantlessProduct, note: undefined };

    await expect(repository.findBatchDuplicates([bare, { ...bare }])).resolves.toEqual([]);
    expect(getAllAsync).not.toHaveBeenCalled();
  });

  it('does not remember a category for a capture that has no merchant', async () => {
    const runAsync = vi.fn().mockResolvedValue(undefined);
    const repository = new SqliteCaptureRepository({ runAsync } as never);

    await repository.rememberCategory('', 'shopping', 'ocr');
    expect(runAsync).not.toHaveBeenCalled();

    await repository.rememberCategory('Cafe', 'dining', 'ocr');
    expect(runAsync).toHaveBeenCalledTimes(1);
  });
});

describe('SqliteCaptureRepository diagnostic activity read', () => {
  it('maps recent capture events and applies the since window, source filter, and bounded limit', async () => {
    const getAllAsync = vi.fn().mockResolvedValue([
      { id: 'e1', source: 'auto_capture', status: 'duplicate_skipped', merchant: 'Cafe', amount: 12.5, category: 'dining', error_code: null, created_at: 500, updated_at: 500 },
      { id: 'e2', source: 'auto_capture', status: 'discarded', merchant: null, amount: null, category: null, error_code: 'parse_failed', created_at: 400, updated_at: 400 },
    ]);
    const repository = new SqliteCaptureRepository({ getAllAsync } as never);

    const events = await repository.listEvents({ since: 100, sources: ['auto_capture'], limit: 10 });

    expect(events).toEqual([
      { id: 'e1', source: 'auto_capture', status: 'duplicate_skipped', merchant: 'Cafe', amount: 12.5, category: 'dining', errorCode: null, createdAt: 500, updatedAt: 500 },
      { id: 'e2', source: 'auto_capture', status: 'discarded', merchant: null, amount: null, category: null, errorCode: 'parse_failed', createdAt: 400, updatedAt: 400 },
    ]);
    const [sql, params] = getAllAsync.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('created_at >= ?');
    expect(sql).toContain('source IN (?)');
    expect(sql).toContain('ORDER BY created_at DESC LIMIT ?');
    expect(params).toEqual([100, 'auto_capture', 10]);
  });

  it('defaults to the 30 day window and clamps the requested limit', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000_000_000);
    const getAllAsync = vi.fn().mockResolvedValue([]);
    const repository = new SqliteCaptureRepository({ getAllAsync } as never);

    await repository.listEvents({ limit: 10_000 });
    const [, params] = getAllAsync.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual([1_000_000_000_000 - 30 * 86400000, 200]);

    await repository.listEvents({ limit: 0 });
    const [, capped] = getAllAsync.mock.calls[1] as [string, unknown[]];
    expect(capped).toEqual([1_000_000_000_000 - 30 * 86400000, 1]);
    vi.useRealTimers();
  });
});

describe('SqliteCaptureRepository reimbursable persistence', () => {
  it('persists the reimbursable flag through the shared save boundary', async () => {
    const getFirstAsync = vi.fn()
      .mockResolvedValueOnce({ value: 'USD' })
      .mockResolvedValueOnce(null);
    const runAsync = vi.fn().mockResolvedValue(undefined);
    const repository = new SqliteCaptureRepository({ getFirstAsync, runAsync } as never);

    await repository.save({ merchant: 'Cafe', amount: 12.5, currency: 'USD', category: 'dining', date: 1, source: 'manual', isReimbursable: true });

    const insert = runAsync.mock.calls.find(([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO expenses')) as [string, unknown[]];
    expect(insert[0]).toContain('is_reimbursable');
    expect(insert[0]).toContain('source');
    const columns = insert[0].slice(insert[0].indexOf('(') + 1, insert[0].indexOf(')')).split(',').map(column => column.trim());
    expect(insert[1][columns.indexOf('is_reimbursable')]).toBe(1);
    expect(insert[1][columns.indexOf('source')]).toBe('manual');
  });
});

// Phase 21, Issue 5. Repeats now offers daily, weekly, monthly and custom for
// both entry kinds, so the capture handoff is exercised for all four against the
// row it actually inserts, not against the normalized helper alone.
describe('SqliteCaptureRepository recurring template handoff', () => {
  const anchor = new Date(2026, 0, 1, 15, 30).getTime(); // Thursday

  function handoffRepository() {
    const runAsync = vi.fn().mockResolvedValue(undefined);
    const getFirstAsync = vi.fn().mockResolvedValue(null);
    const repository = new SqliteCaptureRepository({ runAsync, getFirstAsync } as never);
    const insertParams = () => {
      const insert = runAsync.mock.calls.find(([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO recurring_templates')) as [string, unknown[]];
      return insert[1];
    };
    return { repository, insertParams };
  }

  it('persists a daily expense schedule with its next occurrence after the saved date', async () => {
    const { repository, insertParams } = handoffRepository();

    await repository.getRecurringTemplateHandoff().createFromCapture({
      merchant: 'Gym', amount: 40, currency: 'USD', category: 'health', date: anchor, source: 'manual',
      isRecurring: true, recurrenceInterval: 'daily',
    });

    const params = insertParams();
    expect(params[1]).toBe('Gym');
    expect(params[6]).toBe('daily');
    expect(params[7]).toBeNull();
    expect(params[9]).toBe('expense');
    expect(params[8]).toBe(computeNextDueDate('daily', [], anchor));
    expect(params[8]).not.toBe(anchor);
  });

  it('persists a weekly income schedule with the income type', async () => {
    const { repository, insertParams } = handoffRepository();

    await repository.getRecurringTemplateHandoff().createFromCapture({
      sourceName: 'Payroll', amount: 900, currency: 'USD', category: 'salary', date: anchor, source: 'manual',
      isRecurring: true, recurrenceInterval: 'weekly',
    });

    const params = insertParams();
    expect(params[1]).toBe('Payroll');
    expect(params[6]).toBe('weekly');
    expect(params[9]).toBe('income');
    expect(params[8]).toBe(computeNextDueDate('weekly', [], anchor));
  });

  it('keeps custom weekdays for both an expense and an income schedule', async () => {
    const expense = handoffRepository();
    await expense.repository.getRecurringTemplateHandoff().createFromCapture({
      merchant: 'Market', amount: 60, currency: 'USD', category: 'groceries', date: anchor, source: 'manual',
      isRecurring: true, recurrenceInterval: 'custom', recurrenceDays: '[1,3]',
    });
    expect(expense.insertParams()[6]).toBe('custom');
    expect(expense.insertParams()[7]).toBe('[1,3]');
    expect(expense.insertParams()[8]).toBe(computeNextDueDate('custom', [1, 3], anchor));

    const income = handoffRepository();
    await income.repository.getRecurringTemplateHandoff().createFromCapture({
      sourceName: 'Client', amount: 500, currency: 'USD', category: 'other', date: anchor, source: 'manual',
      isRecurring: true, recurrenceInterval: 'custom', recurrenceDays: '[5]',
    });
    expect(income.insertParams()[6]).toBe('custom');
    expect(income.insertParams()[7]).toBe('[5]');
    expect(income.insertParams()[9]).toBe('income');
    expect(income.insertParams()[8]).toBe(computeNextDueDate('custom', [5], anchor));
  });

  it('falls back to monthly for an interval the app does not offer', async () => {
    const { repository, insertParams } = handoffRepository();

    await repository.getRecurringTemplateHandoff().createFromCapture({
      merchant: 'Gym', amount: 40, currency: 'USD', category: 'health', date: anchor, source: 'manual',
      isRecurring: true, recurrenceInterval: 'yearly',
    });

    expect(insertParams()[6]).toBe('monthly');
    expect(insertParams()[7]).toBeNull();
  });
});

// Phase 21, Issue 6. The merchant rule already says a record with no name has no
// identity to compare; the same now holds for an income source.
describe('income duplicate identity with an optional source name', () => {
  it('does not match an income row that has no source name', async () => {
    const getFirstAsync = vi.fn().mockResolvedValue({ id: 'existing', source: '', amount: 50, currency: 'USD', category: 'other', date: 1, created_at: 1 });
    const repository = new SqliteCaptureRepository({ getFirstAsync } as never);

    await expect(repository.findIncomeDuplicate({ sourceName: '', amount: 50, date: 1 })).resolves.toBeNull();
    expect(getFirstAsync).not.toHaveBeenCalled();
  });

  it('keeps matching a named source against the stored row', async () => {
    const existing = { id: 'existing', source: 'Employer', amount: 50, currency: 'USD', category: 'salary', date: 1, created_at: 1 };
    const getFirstAsync = vi.fn().mockResolvedValue(existing);
    const repository = new SqliteCaptureRepository({ getFirstAsync } as never);

    await expect(repository.findIncomeDuplicate({ sourceName: 'employer', amount: 50, date: 1 }))
      .resolves.toEqual({ existing, reason: 'source_amount_24h' });
  });

  it('writes a manual income with no source name and refuses a blank one from a parser', async () => {
    const getFirstAsync = vi.fn().mockResolvedValue(null);
    const runAsync = vi.fn().mockResolvedValue(undefined);
    const repository = new SqliteCaptureRepository({ getFirstAsync, runAsync } as never);

    await expect(repository.saveIncome({ sourceName: '', amount: 50, currency: 'USD', category: 'other', date: 1, source: 'manual' }))
      .resolves.toMatchObject({ source: '', amount: 50 });

    const insert = runAsync.mock.calls.find(([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO income')) as [string, unknown[]];
    expect(insert[1][1]).toBe('');

    await expect(repository.saveIncome({ sourceName: '', amount: 50, currency: 'USD', category: 'other', date: 1, source: 'import' }))
      .rejects.toMatchObject({ name: 'IncomeValidationError', field: 'sourceName' });
  });
});
