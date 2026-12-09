import { parseImportDate } from '../data/dateInput';
import { clampTransactionDate } from '../utils/transactionDate';
import { normalizeAiError, type AiProvider, type AiProviderClient, type AiFeature } from './contracts';
import { extractJsonObject } from './parsing';

// Phase 21, Issue 11. Voice expense and income extraction.
//
// Two paths produce the same typed drafts:
// - `extractVoiceTransactions` asks the active provider for structured drafts and
//   grounds the prompt in real categories, the display currency, the current local
//   date and time, and recent merchants.
// - `parseVoiceTranscriptLocally` is a deterministic parser over the transcript.
//   It runs when there is no connection, no key, or an unusable provider answer,
//   so voice capture always degrades to real drafts instead of a dead end.
//
// Audio is transient by construction: `audioBase64`/`audioMimeType` are forwarded
// on the one request that needs them and never stored, logged, or returned. This
// module writes nothing and reads no key itself; the key is passed straight into
// the injected client.
//
// Every draft is verified by the user before saving. Nothing here saves anything.

export type VoiceDraftKind = 'expense' | 'income';

// The fields a draft can ask the user to check. `kind` is here because direction
// can be inferred from a single word, which is exactly the sort of guess worth
// highlighting before a save.
export type VoiceDraftField =
  | 'kind'
  | 'amount'
  | 'currency'
  | 'merchant'
  | 'sourceName'
  | 'category'
  | 'date'
  | 'note';

export const VOICE_DRAFT_FIELDS: readonly VoiceDraftField[] = [
  'kind', 'amount', 'currency', 'merchant', 'sourceName', 'category', 'date', 'note',
];

interface VoiceDraftBase {
  amount: number;
  currency: string;
  category: string;
  date: number;
  note?: string;
  // Provider-reported confidence in (0, 1], or the parser's own estimate for a
  // local draft. Null when a provider supplied no value: never synthesized into a
  // certainty the app did not receive.
  confidence: number | null;
  // Fields with a real reason to double check. Empty means nothing was guessed.
  uncertainFields: VoiceDraftField[];
}

export interface VoiceExpenseDraft extends VoiceDraftBase {
  kind: 'expense';
  // Optional by product rule (Phase 21, Issue 6): an unnamed expense is a real
  // draft, and the verification form shows the blank field.
  merchant: string;
}

export interface VoiceIncomeDraft extends VoiceDraftBase {
  kind: 'income';
  sourceName: string;
}

export type VoiceDraftItem = VoiceExpenseDraft | VoiceIncomeDraft;

export interface VoiceExtractionCategory {
  id: string;
  title: string;
}

export interface VoiceExtractionContext {
  categories: VoiceExtractionCategory[];
  currency: string;
  now: number;
  merchants: string[];
  // Category ids the app already learned for a merchant from earlier corrections,
  // keyed by the normalized merchant name. Voice capture reads that memory rather
  // than guessing a category a second time, and never writes it.
  merchantCategories?: Record<string, string>;
}

export interface VoiceParseOptions {
  categories: VoiceExtractionCategory[];
  currency: string;
  now: number;
  // Recent merchant names, used by the local parser to recognise a store the user
  // already has. Optional because reading a provider answer does not need it.
  merchants?: string[];
  // Remembered merchant to category ids, the same memory the capture paths read.
  merchantCategories?: Record<string, string>;
}

// The provider boundary. The same shape the narrative digest uses, so a caller can
// pass its existing provider context without a second adapter.
export interface VoiceExtractionProvider {
  isConnected: boolean;
  provider: AiProvider;
  apiKey: string | null;
  model: string;
  client: AiProviderClient;
}

export type VoiceExtractionFallbackReason = 'offline' | 'missing_key' | 'provider' | 'invalid_response' | 'cancelled' | 'empty_transcript';

export interface VoiceExtractionResult {
  items: VoiceDraftItem[];
  // Which path produced the drafts. The verification sheet states this, so the
  // user always knows whether a provider or the local parser read the note.
  source: 'ai' | 'local';
  // Why the local parser answered instead of the provider, when it did.
  fallbackReason?: VoiceExtractionFallbackReason;
}

export const VOICE_NOTE_LIMIT = 160;
const VOICE_FEATURE: AiFeature = 'voice_capture';

const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAY_TITLES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const INCOME_TOKENS = /\b(earned|earn|received|receive|got paid|salary|wages|income|credited|credit|refund|refunded|bonus|commission|paid me|payment from)\b/;
const EXPENSE_TOKENS = /\b(spent|spend|paid|pay|bought|buy|cost|costs|expense|purchased|purchase|dash|dashed|recharge|topped up|subscribed|transferred|sent)\b/;
const CLAUSE_SEPARATOR = /[,;\n]+|\.(?:\s+|$)|\band\b|\bthen\b/gi;
const AMOUNT_WITH_K = /(\d[\d,]*(?:\.\d+)?)\s*k\s*(\d+)?/i;
const PLAIN_AMOUNT = /(\d[\d,]*(?:\.\d+)?)/;
const DATE_LIKE = /\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g;
const TIME_LIKE = /\b(?:at\s+)?\d{1,2}:\d{2}\s*(?:am|pm)?\b/gi;
const MERCHANT_STOP_WORDS = new Set([
  'the', 'a', 'an', 'my', 'some', 'today', 'yesterday', 'this', 'last', 'morning', 'afternoon',
  'evening', 'night', 'and', 'for', 'on', 'with', 'i', 'we', 'it',
]);

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function normalizeKey(value: string): string {
  // Matches the key the capture memory stores, so a remembered category lookup
  // finds the same entry for "Shoprite", "shoprite" and "SHOPRITE ".
  return value.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function shiftDays(now: number, days: number): number {
  const date = new Date(now);
  return new Date(
    date.getFullYear(), date.getMonth(), date.getDate() + days,
    date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds(),
  ).getTime();
}

// Spoken amounts, including the shorthand that actually appears in a note:
// `5000`, `5,000`, `5k`, `2k5` and `2.5k`. The `k` form is read as thousands with
// whatever follows the `k` treated as the fractional part, so `2k5` is 2500 and
// `2k50` is also 2500. Date-shaped and time-shaped tokens are removed before a
// plain number is read, so "on 12/09" cannot become the amount.
export function parseSpokenAmount(text: string): number | null {
  const withK = AMOUNT_WITH_K.exec(text);
  if (withK) {
    const digits = withK[1].replace(/,/g, '');
    const decimalIndex = digits.indexOf('.');
    const whole = decimalIndex >= 0 ? digits.slice(0, decimalIndex) : digits;
    const fraction = (decimalIndex >= 0 ? digits.slice(decimalIndex + 1) : '') + (withK[2] ?? '');
    const value = Number(fraction ? `${whole}.${fraction}` : whole) * 1000;
    return Number.isFinite(value) && value > 0 ? round2(value) : null;
  }
  const cleaned = text.replace(DATE_LIKE, ' ').replace(TIME_LIKE, ' ');
  const plain = PLAIN_AMOUNT.exec(cleaned);
  if (!plain) return null;
  const value = Number(plain[1].replace(/,/g, ''));
  return Number.isFinite(value) && value > 0 ? round2(value) : null;
}

// A spoken date, resolved against the current local date. Only forms with one
// reading are recognised: today, yesterday, this morning or evening, and a weekday
// name, which means the most recent occurrence of that day.
export function resolveSpokenDate(text: string, now: number): { date: number; matched: boolean } {
  const lower = text.toLowerCase();
  if (/\byesterday\b/.test(lower)) return { date: shiftDays(now, -1), matched: true };
  if (/\b(today|tonight|this morning|this afternoon|this evening|just now)\b/.test(lower)) return { date: now, matched: true };
  for (let index = 0; index < WEEKDAY_NAMES.length; index += 1) {
    const match = new RegExp(`\\b(last\\s+|on\\s+|this\\s+)?${WEEKDAY_NAMES[index]}\\b`).exec(lower);
    if (!match) continue;
    const currentDay = new Date(now).getDay();
    const diff = (currentDay - index + 7) % 7;
    // "last Friday" said on a Friday means a week ago, not today.
    const back = match[1]?.trim() === 'last' && diff === 0 ? 7 : diff;
    return { date: shiftDays(now, -back), matched: true };
  }
  return { date: now, matched: false };
}

function splitClauses(transcript: string): string[] {
  return transcript.split(CLAUSE_SEPARATOR).map(clause => clause.trim()).filter(Boolean);
}

function matchCategoryId(text: string, categories: VoiceExtractionCategory[]): string | null {
  const padded = ` ${normalizeKey(text)} `;
  let best: { id: string; length: number } | null = null;
  for (const category of categories) {
    for (const candidate of [category.title, category.id]) {
      const key = normalizeKey(candidate);
      if (!key) continue;
      const matched = padded.includes(` ${key} `) || padded.includes(` ${key}s `);
      if (matched && (!best || key.length > best.length)) best = { id: category.id, length: key.length };
    }
  }
  return best?.id ?? null;
}

function resolveCategory(value: string, categories: VoiceExtractionCategory[]): { id: string; matched: boolean } {
  const key = normalizeKey(value);
  if (!key) return { id: 'other', matched: false };
  const byId = categories.find(category => normalizeKey(category.id) === key);
  if (byId) return { id: byId.id, matched: true };
  const byTitle = categories.find(category => normalizeKey(category.title) === key);
  if (byTitle) return { id: byTitle.id, matched: true };
  // Unknown or absent ids map to the app's own fallback rather than a made-up one.
  return { id: 'other', matched: false };
}

function extractMerchantPhrase(clause: string, known: string[]): string {
  const padded = ` ${normalizeKey(clause)} `;
  const knownMatch = known
    .map(name => name.trim())
    .filter(name => {
      const key = normalizeKey(name);
      return key.length > 0 && (padded.includes(` ${key} `) || padded.includes(` ${key}s `));
    })
    .sort((a, b) => b.length - a.length)[0];
  if (knownMatch) return knownMatch;

  const preposition = /\b(?:at|from|to)\s+([A-Za-z0-9'&.-]+(?:\s+[A-Za-z0-9'&.-]+){0,3})/.exec(clause);
  if (!preposition) return '';
  const kept: string[] = [];
  for (const word of preposition[1].split(/\s+/)) {
    const cleaned = word.replace(/[.,!?;:]+$/, '');
    if (!cleaned || MERCHANT_STOP_WORDS.has(cleaned.toLowerCase())) break;
    kept.push(cleaned);
    if (kept.length === 3) break;
  }
  return kept.join(' ');
}

function localConfidence(matched: { category: boolean; merchant: boolean; date: boolean }): number {
  // A real estimate from what the parser recognised, not a claim of certainty.
  const score = 0.4 + (matched.category ? 0.2 : 0) + (matched.merchant ? 0.2 : 0) + (matched.date ? 0.2 : 0);
  return round2(Math.min(score, 1));
}

function clampDraftDate(date: number, now: number): number {
  return clampTransactionDate(date, now) ?? now;
}

// The deterministic offline path. Every draft traces to a number the note contains,
// so a note with no amount produces no draft rather than a placeholder. Direction
// carries forward from the previous clause, which is how "spent 2k at Shoprite and
// 5k on fuel" keeps both clauses as expenses.
export function parseVoiceTranscriptLocally(transcript: string, options: VoiceParseOptions): VoiceDraftItem[] {
  const drafts: VoiceDraftItem[] = [];
  let carriedKind: VoiceDraftKind | null = null;
  // A spoken note usually names the time once, often at the end ("... yesterday").
  // That reference applies to the whole note, so a clause without its own date word
  // inherits the one found anywhere in the transcript instead of defaulting to now.
  const transcriptDate = resolveSpokenDate(transcript, options.now);

  for (const clause of splitClauses(transcript)) {
    const amount = parseSpokenAmount(clause);
    if (amount === null) continue;
    const lower = clause.toLowerCase();
    const explicitKind: VoiceDraftKind | null = INCOME_TOKENS.test(lower) ? 'income' : EXPENSE_TOKENS.test(lower) ? 'expense' : null;
    const kind = explicitKind ?? carriedKind ?? 'expense';
    if (explicitKind) carriedKind = explicitKind;

    const merchant = extractMerchantPhrase(clause, options.merchants ?? []);
    // The remembered category for a known merchant is real user data and beats a
    // spoken keyword, which is why it is read first. An id that no longer exists in
    // the catalogue is ignored instead of being written back as a dead reference.
    const remembered = merchant ? options.merchantCategories?.[normalizeKey(merchant)] : undefined;
    const rememberedCategory = remembered ? options.categories.find(category => category.id === remembered)?.id : undefined;
    const categoryId = rememberedCategory ?? matchCategoryId(clause, options.categories);
    const clauseDate = resolveSpokenDate(clause, options.now);
    const spokenDate = clauseDate.matched ? clauseDate : transcriptDate;

    const uncertainFields: VoiceDraftField[] = [];
    if (!explicitKind) uncertainFields.push('kind');
    if (!categoryId) uncertainFields.push('category');
    if (!spokenDate.matched) uncertainFields.push('date');

    const base: VoiceDraftBase = {
      amount,
      currency: options.currency,
      category: categoryId ?? 'other',
      date: clampDraftDate(spokenDate.date, options.now),
      note: clause.slice(0, VOICE_NOTE_LIMIT),
      confidence: localConfidence({ category: categoryId !== null, merchant: merchant.length > 0, date: spokenDate.matched }),
      uncertainFields,
    };

    drafts.push(kind === 'income' ? { ...base, kind, sourceName: merchant } : { ...base, kind, merchant });
  }

  return drafts;
}

function formatPromptTimestamp(now: number): string {
  const date = new Date(now);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} ${WEEKDAY_TITLES[date.getDay()]}`;
}

// The prompt contract. It names only real local context: the user's own category
// ids and titles, the display currency, the current local date and time, and the
// merchants they actually use. There is no example transaction, no sample amount,
// and no currency symbol written into it.
export function buildVoiceExtractionPrompt(transcript: string, context: VoiceExtractionContext): string {
  const catalogue = context.categories.map(category => `${category.id} (${category.title})`).join(', ');
  const merchants = context.merchants.map(name => name.trim()).filter(Boolean).slice(0, 20).join(', ');
  return [
    'You extract personal finance drafts from a spoken note. The user will verify every draft before anything is saved.',
    `Current local date and time: ${formatPromptTimestamp(context.now)}.`,
    `The user's display currency is ${context.currency}.`,
    `Known category ids and titles: ${catalogue || 'other (Other)'}.`,
    merchants ? `Recently used merchants: ${merchants}.` : 'No merchant history is available yet.',
    'Return ONLY a JSON object shaped exactly like {"items":[...]} with no other text.',
    'Each item: {"kind":"expense"|"income","amount":number,"currency":"CODE","merchant":string,"sourceName":string,"category":string,"date":string,"note":string,"confidence":number,"uncertainFields":string[]}.',
    'kind is required. Use merchant for an expense and sourceName for an income.',
    'amount must be a positive number. Expand shorthand: 5k is 5000, 2k5 is 2500, 2.5k is 2500.',
    'category must be one of the known category ids. If nothing matches, use other.',
    'date must resolve today, yesterday, this morning and weekday words against the current local date and time above. Never return a date in the future.',
    'confidence must be between 0 and 1. uncertainFields must name the fields the user should check, from kind, amount, currency, merchant, sourceName, category, date, note.',
    'One spoken transaction produces one item. Do not invent a transaction, a merchant, a category or an amount the note does not contain.',
    `Spoken note: """${transcript}"""`,
  ].join('\n');
}

function readRawItems(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    const items = (value as { items?: unknown }).items;
    if (Array.isArray(items)) return items;
  }
  return [];
}

function readAmount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? round2(value) : null;
  if (typeof value !== 'string') return null;
  const direct = Number(value.replace(/,/g, '').trim());
  if (Number.isFinite(direct) && direct > 0) return round2(direct);
  return parseSpokenAmount(value);
}

function readDate(value: unknown, now: number): { date: number; matched: boolean } {
  if (typeof value === 'number' && Number.isFinite(value)) return { date: value, matched: true };
  if (typeof value !== 'string') return { date: now, matched: false };
  const trimmed = value.trim();
  const spoken = resolveSpokenDate(trimmed, now);
  if (spoken.matched) return spoken;
  const parsed = parseImportDate(trimmed);
  if (parsed.valid) return { date: parsed.value, matched: true };
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric > 0) return { date: numeric, matched: true };
  return { date: now, matched: false };
}

function readConfidence(value: unknown): number | null {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(numeric) && numeric > 0 && numeric <= 1 ? numeric : null;
}

function readUncertainFields(value: unknown): VoiceDraftField[] {
  if (!Array.isArray(value)) return [];
  const fields = value
    .map(entry => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry): entry is VoiceDraftField => (VOICE_DRAFT_FIELDS as readonly string[]).includes(entry));
  return [...new Set(fields)];
}

function toDraft(raw: unknown, options: VoiceParseOptions): VoiceDraftItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  // An item with no readable amount cannot be prefilled, so it is dropped rather
  // than given a fabricated value. The transcript stays on screen, so the user can
  // see what was missed and type it.
  const amount = readAmount(record.amount);
  if (amount === null) return null;

  const rawKind = readString(record.kind).toLowerCase();
  const explicitKind: VoiceDraftKind | null = rawKind === 'income' ? 'income' : rawKind === 'expense' ? 'expense' : null;
  const category = resolveCategory(readString(record.category), options.categories);
  const resolvedDate = readDate(record.date, options.now);

  const uncertainFields = new Set(readUncertainFields(record.uncertainFields));
  if (!explicitKind) uncertainFields.add('kind');
  if (!category.matched) uncertainFields.add('category');
  if (!resolvedDate.matched) uncertainFields.add('date');

  const base: VoiceDraftBase = {
    amount,
    currency: (readString(record.currency) || options.currency).toUpperCase(),
    category: category.id,
    date: clampDraftDate(resolvedDate.date, options.now),
    note: readString(record.note).slice(0, VOICE_NOTE_LIMIT) || undefined,
    confidence: readConfidence(record.confidence),
    uncertainFields: [...uncertainFields],
  };

  return explicitKind === 'income'
    ? { ...base, kind: 'income', sourceName: readString(record.sourceName) }
    : { ...base, kind: 'expense', merchant: readString(record.merchant) };
}

// Reads a balanced JSON slice of either kind. The object helper in parsing.ts is
// the receipt contract and only looks for an object; a provider answering voice
// capture may also return a bare array, so both shapes are located here before the
// object path is used.
function findBalancedSlice(text: string, openIndex: number, open: string, close: string): string | null {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const char = text[i];
    if (escaped) { escaped = false; continue; }
    if (char === '\\' && quoted) { escaped = true; continue; }
    if (char === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if (char === open) depth += 1;
    if (char === close) {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex, i + 1);
    }
  }
  return null;
}

function readPayload(text: string): unknown {
  const objectStart = text.indexOf('{');
  const arrayStart = text.indexOf('[');
  if (arrayStart >= 0 && (objectStart < 0 || arrayStart < objectStart)) {
    const slice = findBalancedSlice(text, arrayStart, '[', ']');
    if (slice === null) return null;
    try {
      return JSON.parse(slice);
    } catch {
      return null;
    }
  }
  try {
    return extractJsonObject(text);
  } catch {
    return null;
  }
}

// Reads the provider answer. Malformed JSON, a missing items array and an item with
// no usable amount are all recoverable: the function returns the drafts it could
// read, and the caller falls back to the local parser when there are none. Nothing
// here throws, so a provider that wrapped its JSON in prose still yields drafts.
export function parseVoiceExtractionResponse(text: string, options: VoiceParseOptions): VoiceDraftItem[] {
  const parsed = readPayload(text);
  if (parsed === null) return [];
  return readRawItems(parsed)
    .map(item => toDraft(item, options))
    .filter((item): item is VoiceDraftItem => item !== null);
}

export interface VoiceExtractionRequest {
  transcript: string;
  context: VoiceExtractionContext;
  provider: VoiceExtractionProvider;
  // Transient audio for this one call. Never stored, never logged.
  audioBase64?: string;
  audioMimeType?: string;
  signal?: AbortSignal;
}

// The one entry point the voice sheet calls. Offline, a missing key, a provider
// failure, an empty answer and an unusable answer all resolve to the deterministic
// local drafts, with the reason stated so the sheet can say which path answered.
// A cancellation resolves to no drafts, because the user asked to stop.
export async function extractVoiceTransactions(request: VoiceExtractionRequest): Promise<VoiceExtractionResult> {
  const transcript = request.transcript.trim();
  const localItems = (): VoiceDraftItem[] => parseVoiceTranscriptLocally(transcript, request.context);

  if (!transcript && !request.audioBase64) return { items: [], source: 'local', fallbackReason: 'empty_transcript' };
  const { provider } = request;
  if (!provider.isConnected) return { items: localItems(), source: 'local', fallbackReason: 'offline' };
  if (!provider.apiKey) return { items: localItems(), source: 'local', fallbackReason: 'missing_key' };

  try {
    const response = await provider.client.generate({
      feature: VOICE_FEATURE,
      model: provider.model,
      prompt: buildVoiceExtractionPrompt(transcript, request.context),
      audioBase64: request.audioBase64,
      audioMimeType: request.audioMimeType,
      signal: request.signal,
    }, provider.apiKey);
    const items = parseVoiceExtractionResponse(response.text, request.context);
    if (items.length > 0) return { items, source: 'ai' };
    return { items: localItems(), source: 'local', fallbackReason: 'invalid_response' };
  } catch (error) {
    const code = normalizeAiError(error, provider.provider).code;
    if (code === 'cancelled') return { items: [], source: 'local', fallbackReason: 'cancelled' };
    const reason: VoiceExtractionFallbackReason = code === 'offline'
      ? 'offline'
      : code === 'invalid_response' ? 'invalid_response' : 'provider';
    return { items: localItems(), source: 'local', fallbackReason: reason };
  }
}
