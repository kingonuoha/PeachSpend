import { describe, expect, it, vi } from 'vitest';
import type { AiProviderClient, ProviderRequest } from './contracts';
import {
  buildVoiceExtractionPrompt, extractVoiceTransactions, parseSpokenAmount, parseVoiceExtractionResponse,
  parseVoiceTranscriptLocally, resolveSpokenDate, VOICE_NOTE_LIMIT, type VoiceExtractionCategory,
  type VoiceExtractionContext, type VoiceExtractionProvider,
} from './voiceCapture';

const NOW = new Date(2026, 11, 9, 22, 43).getTime(); // Wednesday 9 December 2026, 22:43 local.
const DAY_MS = 86_400_000;

const CATEGORIES: VoiceExtractionCategory[] = [
  { id: 'dining', title: 'Dining' },
  { id: 'groceries', title: 'Groceries' },
  { id: 'transport', title: 'Transport' },
  { id: 'salary', title: 'Salary' },
  { id: 'other', title: 'Other' },
];

const context = (overrides: Partial<VoiceExtractionContext> = {}): VoiceExtractionContext => ({
  categories: CATEGORIES,
  currency: 'NGN',
  now: NOW,
  merchants: ['Shoprite', 'Uber'],
  merchantCategories: { shoprite: 'groceries', uber: 'transport' },
  ...overrides,
});

function provider(overrides: Partial<VoiceExtractionProvider> = {}): VoiceExtractionProvider {
  const client: AiProviderClient = {
    provider: 'gemini',
    generate: vi.fn(async () => ({ text: '{"items":[]}', provider: 'gemini' as const, model: 'm' })),
  };
  return { isConnected: true, provider: 'gemini', apiKey: 'key', model: 'gemini-2.5-flash', client, ...overrides };
}

describe('spoken amount parsing', () => {
  it('reads digits, grouped thousands and decimals', () => {
    expect(parseSpokenAmount('spent 5000 on fuel')).toBe(5000);
    expect(parseSpokenAmount('spent 5,000 on fuel')).toBe(5000);
    expect(parseSpokenAmount('spent 4999.99 on fuel')).toBe(4999.99);
  });

  it('expands the k shorthand in every spoken form', () => {
    expect(parseSpokenAmount('spent 5k on fuel')).toBe(5000);
    expect(parseSpokenAmount('spent 5K on fuel')).toBe(5000);
    expect(parseSpokenAmount('spent 2k5 on fuel')).toBe(2500);
    expect(parseSpokenAmount('spent 2k50 on fuel')).toBe(2500);
    expect(parseSpokenAmount('spent 2.5k on fuel')).toBe(2500);
    expect(parseSpokenAmount('earned 12k')).toBe(12000);
  });

  it('does not read a date or a time as the amount', () => {
    expect(parseSpokenAmount('paid 4500 on 12/09')).toBe(4500);
    expect(parseSpokenAmount('paid 750 at 22:43')).toBe(750);
  });

  it('returns nothing when the note holds no positive number', () => {
    expect(parseSpokenAmount('lunch with Ada')).toBeNull();
    expect(parseSpokenAmount('spent 0')).toBeNull();
    expect(parseSpokenAmount('')).toBeNull();
  });
});

describe('spoken date resolution', () => {
  it('resolves today and yesterday against the current local time', () => {
    expect(resolveSpokenDate('bought lunch today', NOW)).toEqual({ date: NOW, matched: true });
    expect(resolveSpokenDate('bought lunch yesterday', NOW)).toEqual({ date: NOW - DAY_MS, matched: true });
  });

  it('resolves a weekday name to its most recent occurrence and handles last', () => {
    // 9 December 2026 is a Wednesday, so Monday is two days back.
    expect(new Date(resolveSpokenDate('on monday', NOW).date).getDay()).toBe(1);
    expect(new Date(resolveSpokenDate('on monday', NOW).date).getDate()).toBe(7);
    expect(new Date(resolveSpokenDate('last friday', NOW).date).getDate()).toBe(4);
    // "last Wednesday" said on a Wednesday is a week ago, not today.
    expect(new Date(resolveSpokenDate('last wednesday', NOW).date).getDate()).toBe(2);
  });

  it('reports no match for a note with no date word', () => {
    expect(resolveSpokenDate('fuel 5k', NOW)).toEqual({ date: NOW, matched: false });
  });
});

describe('voice extraction prompt', () => {
  it('grounds the model in real categories, currency, local time and merchant history', () => {
    const prompt = buildVoiceExtractionPrompt('spent 5k at Shoprite', context());

    expect(prompt).toContain('dining (Dining)');
    expect(prompt).toContain('groceries (Groceries)');
    expect(prompt).toContain('display currency is NGN');
    expect(prompt).toContain('2026-12-09 22:43 Wednesday');
    expect(prompt).toContain('Shoprite, Uber');
    expect(prompt).toContain('spent 5k at Shoprite');
    expect(prompt).toContain('Return ONLY a JSON object');
    expect(prompt).toContain('Never return a date in the future');
  });

  it('contains no sample amount and no currency symbol of its own', () => {
    const prompt = buildVoiceExtractionPrompt('note', context({ merchants: [] }));

    expect(prompt).not.toContain('12.50');
    expect(prompt).not.toContain('₦');
    expect(prompt).not.toContain('$');
    expect(prompt).toContain('No merchant history is available yet.');
  });
});

describe('provider response parsing', () => {
  const options = context();

  it('reads a multi-item answer with an expense and an income', () => {
    const drafts = parseVoiceExtractionResponse(JSON.stringify({
      items: [
        { kind: 'expense', amount: 5000, currency: 'NGN', merchant: 'Shoprite', category: 'groceries', date: '2026-12-08', confidence: 0.9, uncertainFields: [] },
        { kind: 'income', amount: 200000, currency: 'NGN', sourceName: 'Employer', category: 'salary', date: '2026-12-01', confidence: 0.8, uncertainFields: ['note'] },
      ],
    }), options);

    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({ kind: 'expense', amount: 5000, merchant: 'Shoprite', category: 'groceries', confidence: 0.9 });
    // A date-only ISO value is read by the shared import date rule as UTC midnight.
    expect(drafts[0].date).toBe(Date.UTC(2026, 11, 8));
    expect(drafts[1]).toMatchObject({ kind: 'income', amount: 200000, sourceName: 'Employer', category: 'salary', uncertainFields: ['note'] });
  });

  it('recovers drafts from JSON wrapped in prose and from a bare array', () => {
    const wrapped = parseVoiceExtractionResponse(
      'Here is the result: {"items":[{"kind":"expense","amount":"2k5","category":"transport","merchant":"Uber","date":"today"}]} Thank you.',
      options,
    );
    expect(wrapped).toHaveLength(1);
    expect(wrapped[0]).toMatchObject({ amount: 2500, merchant: 'Uber', category: 'transport', date: NOW });

    const bare = parseVoiceExtractionResponse('[{"kind":"expense","amount":700,"category":"dining"}]', options);
    expect(bare).toHaveLength(1);
    expect(bare[0]).toMatchObject({ amount: 700, category: 'dining' });
  });

  it('returns nothing for malformed JSON rather than throwing', () => {
    expect(parseVoiceExtractionResponse('not json at all', options)).toEqual([]);
    expect(parseVoiceExtractionResponse('{"items":', options)).toEqual([]);
    expect(parseVoiceExtractionResponse('{"items":"nope"}', options)).toEqual([]);
  });

  it('maps an unknown category to other and flags it, and drops an item with no amount', () => {
    const drafts = parseVoiceExtractionResponse(JSON.stringify({
      items: [
        { kind: 'expense', amount: 1200, category: 'not_a_category', merchant: 'Kiosk' },
        { kind: 'expense', merchant: 'No amount here', category: 'dining' },
      ],
    }), options);

    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ category: 'other', amount: 1200, currency: 'NGN' });
    expect(drafts[0].uncertainFields).toContain('category');
    // No date was supplied, so it is reported as the field to check, not invented.
    expect(drafts[0].uncertainFields).toContain('date');
    expect(drafts[0].date).toBe(NOW);
  });

  it('clamps a future date and never reports certainty the provider did not give', () => {
    const drafts = parseVoiceExtractionResponse(JSON.stringify({
      items: [{ kind: 'expense', amount: 900, category: 'dining', merchant: 'Cafe', date: '2026-12-28', confidence: 4 }],
    }), options);

    expect(drafts[0].date).toBe(NOW);
    expect(drafts[0].confidence).toBeNull();
  });

  it('flags a missing direction instead of silently assuming one', () => {
    const drafts = parseVoiceExtractionResponse('{"items":[{"amount":300,"category":"dining"}]}', options);

    expect(drafts[0]).toMatchObject({ kind: 'expense' });
    expect(drafts[0].uncertainFields).toContain('kind');
  });
});

describe('local transcript parser', () => {
  const options = context();

  it('splits a multi-clause note into one draft per transaction', () => {
    const drafts = parseVoiceTranscriptLocally('Spent 5k at Shoprite and 2k5 on fuel yesterday', options);

    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({ kind: 'expense', amount: 5000, merchant: 'Shoprite', category: 'groceries', currency: 'NGN' });
    expect(drafts[0].date).toBe(NOW - DAY_MS);
    expect(drafts[1]).toMatchObject({ kind: 'expense', amount: 2500, merchant: '' });
    // Direction was inherited from the previous clause rather than spoken in this
    // one, so the draft still asks the user to confirm it.
    expect(drafts[1].uncertainFields).toContain('kind');
  });

  it('keeps mixed income and expense clauses apart', () => {
    const drafts = parseVoiceTranscriptLocally('Earned 200k salary today and spent 3k on groceries', options);

    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({ kind: 'income', amount: 200000, sourceName: '', category: 'salary' });
    expect(drafts[1]).toMatchObject({ kind: 'expense', amount: 3000, category: 'groceries' });
    expect(drafts[1].note).toContain('groceries');
  });

  it('matches a known merchant and a category title from the note', () => {
    const drafts = parseVoiceTranscriptLocally('Paid 4k at Uber for transport', options);

    expect(drafts[0]).toMatchObject({ merchant: 'Uber', category: 'transport' });
    // Category and merchant matched, but no date word was spoken, so the estimate
    // stops short of certainty instead of claiming it.
    expect(drafts[0].confidence).toBe(0.8);
  });

  it('reads the category the app already learned for a known merchant', () => {
    const drafts = parseVoiceTranscriptLocally('Spent 5k at Shoprite', { ...options, merchantCategories: { shoprite: 'groceries' } });

    expect(drafts[0]).toMatchObject({ merchant: 'Shoprite', category: 'groceries' });
    expect(drafts[0].uncertainFields).not.toContain('category');
  });

  it('ignores a remembered category that no longer exists in the catalogue', () => {
    const drafts = parseVoiceTranscriptLocally('Spent 5k at Shoprite', { ...options, merchantCategories: { shoprite: 'deleted-category' } });

    expect(drafts[0].category).toBe('other');
    expect(drafts[0].uncertainFields).toContain('category');
  });

  it('reports the fields it had to guess and caps the note length', () => {
    const longNote = `Spent 1200 on something unclear ${'x'.repeat(200)}`;
    const drafts = parseVoiceTranscriptLocally(longNote, options);

    expect(drafts[0].category).toBe('other');
    expect(drafts[0].uncertainFields).toEqual(expect.arrayContaining(['category', 'date']));
    expect(drafts[0].note?.length).toBe(VOICE_NOTE_LIMIT);
    expect(drafts[0].confidence).toBe(0.4);
  });

  it('produces no draft for a note with no amount', () => {
    expect(parseVoiceTranscriptLocally('lunch with Ada yesterday', options)).toEqual([]);
    expect(parseVoiceTranscriptLocally('', options)).toEqual([]);
  });
});

describe('voice extraction boundary', () => {
  it('degrades to the local parser with no connection and never calls the provider', async () => {
    const generate = vi.fn();
    const result = await extractVoiceTransactions({
      transcript: 'Spent 5k at Shoprite',
      context: context(),
      provider: provider({ isConnected: false, client: { provider: 'gemini', generate } }),
    });

    expect(result).toMatchObject({ source: 'local', fallbackReason: 'offline' });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ amount: 5000, merchant: 'Shoprite' });
    expect(generate).not.toHaveBeenCalled();
  });

  it('degrades to the local parser when no key is configured', async () => {
    const result = await extractVoiceTransactions({
      transcript: 'Earned 20k',
      context: context(),
      provider: provider({ apiKey: null }),
    });

    expect(result).toMatchObject({ source: 'local', fallbackReason: 'missing_key' });
    expect(result.items[0]).toMatchObject({ kind: 'income', amount: 20000 });
  });

  it('falls back on a provider failure and on an unusable answer', async () => {
    const failing: AiProviderClient = { provider: 'gemini', generate: vi.fn(async () => { throw new TypeError('offline'); }) };
    const failed = await extractVoiceTransactions({ transcript: 'spent 5k', context: context(), provider: provider({ client: failing }) });
    expect(failed).toMatchObject({ source: 'local', fallbackReason: 'offline' });

    const junk: AiProviderClient = { provider: 'openrouter', generate: vi.fn(async () => ({ text: 'I could not read that', provider: 'openrouter' as const, model: 'm' })) };
    const unusable = await extractVoiceTransactions({ transcript: 'spent 5k', context: context(), provider: provider({ provider: 'openrouter', client: junk }) });
    expect(unusable).toMatchObject({ source: 'local', fallbackReason: 'invalid_response' });
    expect(unusable.items).toHaveLength(1);
  });

  it('returns no drafts when the user cancels instead of parsing a half-heard note', async () => {
    const { AiError } = await import('./contracts');
    const cancelling: AiProviderClient = { provider: 'gemini', generate: vi.fn(async () => { throw new AiError('cancelled', 'gemini', 'request cancelled'); }) };

    const result = await extractVoiceTransactions({ transcript: 'spent 5k', context: context(), provider: provider({ client: cancelling }) });

    expect(result).toEqual({ items: [], source: 'local', fallbackReason: 'cancelled' });
  });

  it('returns the provider drafts when the answer is usable', async () => {
    const client: AiProviderClient = {
      provider: 'gemini',
      generate: vi.fn(async () => ({
        text: JSON.stringify({ items: [{ kind: 'expense', amount: 5000, category: 'groceries', merchant: 'Shoprite', date: '2026-12-09' }] }),
        provider: 'gemini' as const,
        model: 'gemini-2.5-flash',
      })),
    };

    const result = await extractVoiceTransactions({ transcript: 'spent 5k at Shoprite', context: context(), provider: provider({ client }) });

    expect(result).toMatchObject({ source: 'ai' });
    expect(result.items).toHaveLength(1);
    expect(result.fallbackReason).toBeUndefined();
  });

  it('forwards transient audio on the one request and returns none of it', async () => {
    let seen: ProviderRequest | null = null;
    const client: AiProviderClient = {
      provider: 'gemini',
      generate: vi.fn(async (sent: ProviderRequest) => {
        seen = sent;
        return { text: '{"items":[]}', provider: 'gemini' as const, model: 'm' };
      }),
    };

    const result = await extractVoiceTransactions({
      transcript: '',
      context: context(),
      provider: provider({ client }),
      audioBase64: 'AAAA',
      audioMimeType: 'audio/m4a',
    });

    const forwarded = seen as ProviderRequest | null;
    expect(forwarded).not.toBeNull();
    expect(forwarded).toMatchObject({ feature: 'voice_capture', audioBase64: 'AAAA', audioMimeType: 'audio/m4a' });
    // The audio is not echoed into any draft, note or reason.
    expect(JSON.stringify(result)).not.toContain('AAAA');
  });

  it('answers an empty note with no drafts and no provider call', async () => {
    const generate = vi.fn();
    const result = await extractVoiceTransactions({
      transcript: '   ',
      context: context(),
      provider: provider({ client: { provider: 'gemini', generate } }),
    });

    expect(result).toEqual({ items: [], source: 'local', fallbackReason: 'empty_transcript' });
    expect(generate).not.toHaveBeenCalled();
  });
});
