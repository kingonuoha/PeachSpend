import { describe, expect, it, vi } from 'vitest';
import {
  AUTO_CAPTURE_INCOME_CATEGORY,
  EXCLUDED_AUTO_CAPTURE_PACKAGE_PREFIXES,
  EXCLUDED_AUTO_CAPTURE_PACKAGES,
  createOptionalAutoCaptureSourceAdapter,
  createParsedAutoCaptureSource,
  createNotificationParser,
  detectTransferDirection,
  isExcludedAutoCapturePackage,
  isNonTransactionPromo,
  parseAutoCaptureDetection,
  parseNotificationCandidate,
  resolveSourceDisplayName,
  sanitizeNativeNotification,
  filterSupportedSources,
  isRegistryPackage,
  passesShapedGate,
} from './AutoCaptureSource';
import type { AutoCaptureSourceDescriptor, NativeAutoCaptureNotification, NativeAutoCaptureSourceAdapter } from './contracts';

const source: AutoCaptureSourceDescriptor = {
  id: 'chase', packageName: 'com.chase.sig.android', displayName: 'Chase Mobile', status: 'active',
};
const opaySource: AutoCaptureSourceDescriptor = {
  id: 'opay', packageName: 'team.opay.pay', displayName: 'OPay', status: 'active',
};
const smsFallback: AutoCaptureSourceDescriptor = {
  id: 'com.example.smsapp', packageName: 'com.example.smsapp', displayName: 'com.example.smsapp', status: 'active',
};

const notification: NativeAutoCaptureNotification = {
  id: 'notification-1', packageName: source.packageName, text: 'You made a $42.80 charge at Whole Foods Market.', receivedAt: 10,
};

function fakeAdapter(): NativeAutoCaptureSourceAdapter & { emit(value: NativeAutoCaptureNotification): void } {
  let listener: ((value: NativeAutoCaptureNotification) => void) | undefined;
  return {
    platform: 'android', capability: 'available',
    getPermissionState: vi.fn(async () => ({ status: 'granted' as const, canRequest: false })),
    getSupportedSources: vi.fn(async () => [source]),
    subscribe: (next) => { listener = next; return () => { listener = undefined; }; },
    setLifecycle: vi.fn(),
    openSystemSettings: vi.fn(async () => undefined),
    emit: value => listener?.(value),
  };
}

describe('optional auto-capture source boundary', () => {
  it('returns honest non-crashing capability without native module', async () => {
    const expoGo = createOptionalAutoCaptureSourceAdapter('android');
    const ios = createOptionalAutoCaptureSourceAdapter('ios');
    expect(expoGo.capability).toBe('unavailable');
    expect(ios.capability).toBe('unsupported');
    await expect(expoGo.getPermissionState()).resolves.toEqual({ status: 'unsupported', canRequest: false });
    await expect(expoGo.openSystemSettings()).resolves.toBeUndefined();
  });

  it('filters unsupported packages before parser boundary and hands parsed events onward', () => {
    const adapter = fakeAdapter();
    const events: unknown[] = [];
    const sourceAdapter = createParsedAutoCaptureSource(adapter, createNotificationParser(parseNotificationCandidate), [source]);
    sourceAdapter.setLifecycle?.(true, 'granted');
    sourceAdapter.subscribe(event => events.push(event));
    adapter.emit({ ...notification, packageName: 'unknown.package' });
    adapter.emit(notification);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ candidate: { merchant: 'Whole Foods Market', amount: 42.8, source: 'auto_capture' } });
    expect(adapter.setLifecycle).toHaveBeenCalledWith(true, 'granted');
  });

  it('disables native source before stopping publication', () => {
    const adapter = fakeAdapter();
    const sourceAdapter = createParsedAutoCaptureSource(adapter, createNotificationParser(parseNotificationCandidate), [source]);
    sourceAdapter.setLifecycle?.(true, 'granted');
    sourceAdapter.setLifecycle?.(false, 'granted');
    adapter.emit(notification);
    expect(adapter.setLifecycle).toHaveBeenLastCalledWith(false, 'granted');
  });

  it('parses a 5 digit Naira debit with comma grouping and merchant after at', () => {
    const candidate = parseNotificationCandidate(
      { id: 'naira-debit', packageName: source.packageName, title: 'Debit alert', text: 'N12,500.00 spent at Shoprite on your card.', receivedAt: 20 },
      source,
    );
    expect(candidate).toMatchObject({ merchant: 'Shoprite', amount: 12500, currency: 'NGN' });
  });

  it('parses credit phrasing with merchant after from and a grouped USD amount', () => {
    const candidate = parseNotificationCandidate(
      { id: 'credit', packageName: source.packageName, text: 'Credit alert: your account was credited with $1,234.56 from Jane Doe.', receivedAt: 21 },
      source,
    );
    expect(candidate).toMatchObject({ merchant: 'Jane Doe', amount: 1234.56, currency: 'USD' });
  });

  it('parses merchant after to and survives a missing title without crashing', () => {
    const candidate = parseNotificationCandidate(
      { id: 'transfer', packageName: source.packageName, text: 'You sent NGN 25,000 to John Okoro.', receivedAt: 22 },
      source,
    );
    expect(candidate).toMatchObject({ merchant: 'John Okoro', amount: 25000, currency: 'NGN' });
  });

  it('parses a whole 5 digit Naira amount with no decimals', () => {
    const candidate = parseNotificationCandidate(
      { id: 'naira-whole', packageName: source.packageName, text: 'Debit: N5,000 spent at Ebeano.', receivedAt: 23 },
      source,
    );
    expect(candidate).toMatchObject({ merchant: 'Ebeano', amount: 5000, currency: 'NGN' });
  });

  it('redacts a card ending pattern in memory without leaking raw digits', () => {
    const outcome = createNotificationParser(parseNotificationCandidate).parse(
      { ...notification, text: 'Card ending 1234 charged $42 at Store.' }, source,
    );
    expect(outcome).toMatchObject({
      status: 'parsed',
      event: { candidate: { merchant: 'Store', amount: 42, currency: 'USD', source: 'auto_capture' } },
    });
    expect(JSON.stringify(outcome)).not.toContain('1234');
  });

  it('passes through not_detected status instead of forcing active', () => {
    const idle = { ...source, status: 'not_detected' as const };
    expect(filterSupportedSources([idle], new Set([source.packageName]))).toEqual([idle]);
  });

  it('filters a package outside the allowlist even when installed', () => {
    const clone = { id: 'chase', packageName: 'com.evil.clone', displayName: 'Chase Mobile', status: 'active' as const };
    expect(filterSupportedSources([clone], new Set(['com.evil.clone']))).toEqual([]);
  });

  it('rejects non-transaction notification without exposing raw text', () => {
    const outcome = createNotificationParser(parseNotificationCandidate).parse(
      { ...notification, text: 'Your weekly account summary is ready' }, source,
    );
    expect(outcome).toEqual({ status: 'ignored', code: 'not_transaction' });
    expect(JSON.stringify(outcome)).not.toContain('weekly account');
  });

  it('redacts URLs and sensitive identifiers in memory and enforces the 1200 character boundary', () => {
    const withUrl = sanitizeNativeNotification({ ...notification, text: 'Paid $42 at Corner Store. Visit https://merchant.test/help' });
    expect(withUrl).not.toBeNull();
    expect(withUrl?.text).not.toContain('https://');
    expect(withUrl?.text).not.toContain('merchant.test');
    expect(withUrl?.text).toContain('$42');
    expect(withUrl?.text).toContain('Corner Store');

    const withCard = sanitizeNativeNotification({ ...notification, text: 'Card ending 1234 charged $42 at Store.' });
    expect(withCard).not.toBeNull();
    expect(withCard?.text).not.toContain('1234');
    expect(withCard?.text).toContain('$42');

    const withAccountAndRef = sanitizeNativeNotification({
      ...notification,
      text: 'Debit Amt: NGN5,000 Acc: 001****890 Account 0123456789 Ref: 000013261202142299 Desc: City Mart',
    });
    expect(withAccountAndRef).not.toBeNull();
    expect(withAccountAndRef?.text).not.toContain('001****890');
    expect(withAccountAndRef?.text).not.toContain('0123456789');
    expect(withAccountAndRef?.text).not.toContain('000013261202142299');
    expect(withAccountAndRef?.text).toContain('Amt: NGN5,000');
    expect(withAccountAndRef?.text).toContain('Desc: City Mart');

    expect(sanitizeNativeNotification({ ...notification, text: 'https://promo.example/deal' })).toBeNull();
    expect(sanitizeNativeNotification({ ...notification, text: '1234567890123456' })).toBeNull();
    expect(sanitizeNativeNotification({ ...notification, text: 'x'.repeat(320) })).not.toBeNull();
    expect(sanitizeNativeNotification({ ...notification, text: 'x'.repeat(1201) })).toBeNull();
    expect(JSON.stringify(sanitizeNativeNotification({ ...notification, text: 'x'.repeat(1201) }))).not.toContain('x'.repeat(1201));
  });

  it('normalizes only immutable supported source metadata and rejects stale sources', () => {
    const stale = { ...source, id: 'removed', displayName: 'Attacker label' };
    expect(filterSupportedSources([source, stale], new Set([source.packageName]))).toEqual([source]);
  });

  it('parses a named NG bank debit alert from the extended registry', () => {
    expect(isRegistryPackage('team.opay.pay')).toBe(true);
    const candidate = parseNotificationCandidate(
      { id: 'opay-debit', packageName: opaySource.packageName, title: 'Debit alert', text: 'N12,500.00 spent at Shoprite.', receivedAt: 30 },
      opaySource,
    );
    expect(candidate).toMatchObject({ merchant: 'Shoprite', amount: 12500, currency: 'NGN' });
  });

  it('parses an unlisted package whose text is transaction shaped', () => {
    expect(isRegistryPackage(smsFallback.packageName)).toBe(false);
    expect(passesShapedGate('Your account was debited N25,000 to Jane Doe.')).toBe(true);
    const candidate = parseNotificationCandidate(
      { id: 'sms-debit', packageName: smsFallback.packageName, text: 'Your account was debited N25,000 to Jane Doe.', receivedAt: 31 },
      smsFallback,
    );
    expect(candidate).toMatchObject({ merchant: 'Jane Doe', amount: 25000, currency: 'NGN' });
  });

  it('ignores an unlisted package with an amount but no transaction keyword', () => {
    expect(passesShapedGate('Your reward of $42.80 at Whole Foods Market is ready.')).toBe(false);
    const outcome = createNotificationParser(parseNotificationCandidate).parse(
      { ...notification, packageName: smsFallback.packageName, text: 'Your reward of $42.80 at Whole Foods Market is ready.' },
      smsFallback,
    );
    expect(outcome).toEqual({ status: 'ignored', code: 'not_transaction' });
    expect(JSON.stringify(outcome)).not.toContain('Whole Foods');
  });

  it('yields exactly one event when registry and shape match the same notification', () => {
    const adapter = fakeAdapter();
    const events: unknown[] = [];
    const sourceAdapter = createParsedAutoCaptureSource(adapter, createNotificationParser(parseNotificationCandidate), [source, opaySource]);
    sourceAdapter.setLifecycle?.(true, 'granted');
    sourceAdapter.subscribe(event => events.push(event));
    adapter.emit({
      id: 'dual-match', packageName: opaySource.packageName, title: 'Credit alert',
      text: 'Your OPay account was credited with N25,000 from Jane Doe.', receivedAt: 32,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ candidate: { merchant: 'Jane Doe', amount: 25000, source: 'auto_capture' } });
  });

  it('forwards shaped fallback traffic through the same parse call with no invented name', () => {
    const adapter = fakeAdapter();
    const events: unknown[] = [];
    const sourceAdapter = createParsedAutoCaptureSource(adapter, createNotificationParser(parseNotificationCandidate), [opaySource]);
    sourceAdapter.setLifecycle?.(true, 'granted');
    sourceAdapter.subscribe(event => events.push(event));
    adapter.emit({
      id: 'sms-shaped', packageName: smsFallback.packageName,
      text: 'Your account was debited N25,000 to Jane Doe.', receivedAt: 33,
    });
    adapter.emit({
      id: 'sms-noise', packageName: smsFallback.packageName,
      text: 'Your reward of $42.80 at Whole Foods Market is ready.', receivedAt: 34,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      candidate: { merchant: 'Jane Doe', amount: 25000, note: 'Detected from smsapp' },
    });
  });

  it('gives shaped fallback packages no registry row', () => {
    expect(filterSupportedSources([smsFallback], new Set([smsFallback.packageName]))).toEqual([]);
  });
});

// Phase 16 D1 pins (brief section 3 fixtures, masked exactly as shown, never
// unmasked or expanded). Direction plus Nigerian field parsing plus friendly
// names share the extractors above, so these pin the contract Mobile M2 and
// M3 build against.
describe('phase 16 direction plus Nigerian field parsing plus friendly names', () => {
  // Kingsley device evidence, 2026-11-09, account digits masked as recorded.
  const OPAY_DEBIT_SMS = 'DEBIT ALERT Acc:907****170 Amt:NGN2,000.00 Bal:NGN77,199.58 Date:09-Nov-2026 16:18 Des:For Transfer Via E-Channel Dial *955*100# to cancel SMS Alerts';
  const UBA_CREDIT_SMS = 'Txn:CR Ac:2XX..31X Amt:NGN 2,000.00 Des:TNF-KINGSLEY UZOMA ONUOHA/Transfer from KINGSLEY U Date:09-11-2026 16:18 Bal:NGN 9,693.60';

  const smsSource: AutoCaptureSourceDescriptor = {
    id: 'com.android.mms', packageName: 'com.android.mms', displayName: 'com.android.mms', status: 'active',
  };

  it('routes the OPay debit fixture to an expense with a non footer merchant', () => {
    const detected = parseAutoCaptureDetection(
      { id: 'opay-debit-device', packageName: opaySource.packageName, text: OPAY_DEBIT_SMS, receivedAt: 100 },
      opaySource,
    );
    expect(detected).not.toBeNull();
    expect(detected?.direction).toBe('debit');
    expect(detected?.kind).toBe('expense');
    if (detected?.kind !== 'expense') return;
    expect(detected.candidate).toMatchObject({
      merchant: 'Transfer Via E-Channel',
      amount: 2000,
      currency: 'NGN',
      category: 'other',
      date: 100,
      source: 'auto_capture',
      origin: 'auto_capture',
      note: 'Detected from OPay',
    });
    expect(detected.candidate.merchant.toLowerCase()).not.toContain('cancel');
    expect(detected.candidate.merchant.toLowerCase()).not.toContain('sms alert');
  });

  it('routes the UBA credit fixture to an income candidate with the sender as sourceName', () => {
    const detected = parseAutoCaptureDetection(
      { id: 'uba-credit-device', packageName: smsSource.packageName, text: UBA_CREDIT_SMS, receivedAt: 200 },
      smsSource,
    );
    expect(detected).not.toBeNull();
    expect(detected?.direction).toBe('credit');
    expect(detected?.kind).toBe('income');
    if (detected?.kind !== 'income') return;
    expect(detected.candidate).toMatchObject({
      sourceName: 'KINGSLEY U',
      amount: 2000,
      currency: 'NGN',
      category: AUTO_CAPTURE_INCOME_CATEGORY,
      date: 200,
      source: 'auto_capture',
      origin: 'auto_capture',
      note: 'Detected from Messages',
    });
  });

  it('keeps an ambiguous direction as expense and notes the ambiguity', () => {
    expect(detectTransferDirection('NGN 25,000 at Shoprite')).toBe('ambiguous');
    const detected = parseAutoCaptureDetection(
      { id: 'ambiguous', packageName: source.packageName, text: 'NGN 25,000 at Shoprite', receivedAt: 300 },
      source,
    );
    expect(detected?.direction).toBe('ambiguous');
    expect(detected?.kind).toBe('expense');
    if (detected?.kind !== 'expense') return;
    expect(detected.candidate).toMatchObject({ merchant: 'Shoprite', amount: 25000, currency: 'NGN' });
    expect(detected.candidate.note).toContain('direction unclear, kept as expense');
  });

  it('marks text with both debit and credit signals ambiguous, never a guessed direction', () => {
    expect(detectTransferDirection('Txn:DR debit then Txn:CR credit on one line')).toBe('ambiguous');
    expect(detectTransferDirection('DEBIT ALERT Acc:907****170 Amt:NGN2,000.00')).toBe('debit');
    expect(detectTransferDirection('Txn:CR Ac:2XX..31X Amt:NGN 2,000.00')).toBe('credit');
  });

  it('yields no merchant from footer only text instead of footer garbage', () => {
    const footerOnly = 'Debit alert Amt:NGN2,000.00 Des:Dial *955*100# to cancel SMS Alerts Date:09-Nov-2026';
    expect(parseAutoCaptureDetection(
      { id: 'footer-only', packageName: source.packageName, text: footerOnly, receivedAt: 400 },
      source,
    )).toBeNull();
    expect(parseNotificationCandidate(
      { id: 'footer-only-legacy', packageName: source.packageName, text: footerOnly, receivedAt: 400 },
      source,
    )).toBeNull();
  });

  it('resolves friendly source names and falls back to the short package tail', () => {
    expect(resolveSourceDisplayName('com.android.mms')).toBe('Messages');
    expect(resolveSourceDisplayName('team.opay.pay')).toBe('OPay');
    expect(resolveSourceDisplayName('com.ubanquity.redd.uba')).toBe('UBA Mobile App');
    expect(resolveSourceDisplayName('com.example.smsapp')).toBe('smsapp');
    expect(resolveSourceDisplayName('  ')).toBe('Payment app');
  });
});

// Phase 19 D1 pins using fully anonymized fixtures (zero real personal names
// or real account numbers).
describe('phase 19 redacting sanitizer, real Nigerian bank/OPay parsing, and promo filtering', () => {
  const mmsSource: AutoCaptureSourceDescriptor = {
    id: 'com.android.mms', packageName: 'com.android.mms', displayName: 'Messages', status: 'active',
  };
  const gtbankSource: AutoCaptureSourceDescriptor = {
    id: 'gtbank', packageName: 'com.gtbank.gtworldv1', displayName: 'GTBank', status: 'active',
  };

  it('parses AccessBank multi-line Desc: SMS with Xiaomi grouped-thread prefix and redacts Acc:', () => {
    const rawText = [
      '12 messages | Debit',
      'Amt: NGN15,000.00',
      'Acc: 001****890',
      'Desc: POS PURCHASE/CITY MART LAGOS',
      'Date: 02-Dec-2026 14:22',
      'Avail Bal: NGN142,500.00',
      'Total: NGN142,500.00',
    ].join('\n');

    const sanitized = sanitizeNativeNotification({
      id: 'access-multiline',
      packageName: mmsSource.packageName,
      title: 'AccessBank',
      text: rawText,
      receivedAt: 1000,
    });
    expect(sanitized).not.toBeNull();
    expect(sanitized?.text).not.toContain('12 messages');
    expect(sanitized?.text).not.toContain('001****890');
    expect(sanitized?.text).toContain('Amt: NGN15,000.00');
    expect(sanitized?.text).toContain('Desc: POS PURCHASE/CITY MART LAGOS');

    const detected = parseAutoCaptureDetection(
      { id: 'access-multiline', packageName: mmsSource.packageName, title: 'AccessBank', text: rawText, receivedAt: 1000 },
      mmsSource,
    );
    expect(detected).not.toBeNull();
    expect(detected?.direction).toBe('debit');
    expect(detected?.kind).toBe('expense');
    if (detected?.kind !== 'expense') return;
    expect(detected.candidate).toMatchObject({
      merchant: 'POS PURCHASE/CITY MART LAGOS',
      amount: 15000,
      currency: 'NGN',
      note: 'Detected from Messages',
    });
  });

  it('supports Narration: and Remarks: fields across multi-line bank SMS alerts', () => {
    const debitSms = [
      'Debit Alert',
      'Amt: NGN4,200.00',
      'Narration: Airtime topup at MetroTel',
      'Date: 02-Dec-2026 11:05',
      'Avail Bal: NGN62,000.00',
    ].join('\n');
    const debitDetected = parseAutoCaptureDetection(
      { id: 'narration-debit', packageName: mmsSource.packageName, text: debitSms, receivedAt: 1010 },
      mmsSource,
    );
    expect(debitDetected).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'MetroTel', amount: 4200, currency: 'NGN' },
    });

    const creditSms = [
      'Credit Alert',
      'Amt: NGN25,000.00',
      'Remarks: NIP/Transfer from ADAEZE OKAFOR',
      'Date: 02-Dec-2026 11:30',
      'Total: NGN87,000.00',
    ].join('\n');
    const creditDetected = parseAutoCaptureDetection(
      { id: 'remarks-credit', packageName: mmsSource.packageName, text: creditSms, receivedAt: 1020 },
      mmsSource,
    );
    expect(creditDetected).toMatchObject({
      direction: 'credit',
      kind: 'income',
      candidate: { sourceName: 'ADAEZE OKAFOR', amount: 25000, currency: 'NGN', category: AUTO_CAPTURE_INCOME_CATEGORY },
    });
  });

  it('routes OPay incoming transfers to credit/income, extracts sender, and strips trailing promo text', () => {
    const separated = parseAutoCaptureDetection(
      {
        id: 'opay-incoming-1',
        packageName: opaySource.packageName,
        title: 'Incoming Transfer Successful',
        text: 'ADAEZE OKAFOR has sent you ₦5,000.00. Get up to 6% bonus on OPay Airtime.',
        receivedAt: 2000,
      },
      opaySource,
    );
    expect(separated).not.toBeNull();
    expect(separated?.direction).toBe('credit');
    expect(separated?.kind).toBe('income');
    if (separated?.kind !== 'income') return;
    expect(separated.candidate).toMatchObject({
      sourceName: 'ADAEZE OKAFOR',
      amount: 5000,
      currency: 'NGN',
      category: AUTO_CAPTURE_INCOME_CATEGORY,
      note: 'Detected from OPay',
    });
    expect(separated.candidate.sourceName.toLowerCase()).not.toContain('bonus');
    expect(separated.candidate.sourceName.toLowerCase()).not.toContain('airtime');

    const singleLine = parseAutoCaptureDetection(
      {
        id: 'opay-incoming-2',
        packageName: opaySource.packageName,
        text: 'Incoming Transfer Successful: CHIDI NWOSU has sent you ₦12,500. Get up to 6% bonus on OPay Airtime.',
        receivedAt: 2010,
      },
      opaySource,
    );
    expect(singleLine).toMatchObject({
      direction: 'credit',
      kind: 'income',
      candidate: { sourceName: 'CHIDI NWOSU', amount: 12500, currency: 'NGN' },
    });

    const plainSentYou = parseAutoCaptureDetection(
      {
        id: 'opay-sent-you',
        packageName: opaySource.packageName,
        text: 'SAMUEL EZE sent you ₦3,500.00.',
        receivedAt: 2020,
      },
      opaySource,
    );
    expect(plainSentYou).toMatchObject({
      direction: 'credit',
      kind: 'income',
      candidate: { sourceName: 'SAMUEL EZE', amount: 3500, currency: 'NGN' },
    });

    const receivedWithPromoTail = parseAutoCaptureDetection(
      {
        id: 'opay-received-promo-tail',
        packageName: opaySource.packageName,
        text: 'Received ₦10,000.00 from ADAEZE OKAFOR. Get up to 6% bonus on OPay Airtime.',
        receivedAt: 2030,
      },
      opaySource,
    );
    expect(receivedWithPromoTail).toMatchObject({
      direction: 'credit',
      kind: 'income',
      candidate: { sourceName: 'ADAEZE OKAFOR', amount: 10000, currency: 'NGN' },
    });

    const sentWithPromoTail = parseAutoCaptureDetection(
      {
        id: 'opay-sent-promo-tail',
        packageName: opaySource.packageName,
        text: 'Sent ₦4,500.00 to CITY MART. Get up to 6% bonus on OPay Airtime.',
        receivedAt: 2040,
      },
      opaySource,
    );
    expect(sentWithPromoTail).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'CITY MART', amount: 4500, currency: 'NGN' },
    });

    expect(detectTransferDirection('You sent NGN 25,000 to John Okoro.')).toBe('debit');
    expect(detectTransferDirection('ADAEZE OKAFOR has sent you ₦5,000.00.')).toBe('credit');
  });

  it('parses OPay OWealth Interest Earned as credit/income with the non-generic title', () => {
    const earned = parseAutoCaptureDetection(
      {
        id: 'opay-owealth-1',
        packageName: opaySource.packageName,
        title: 'OWealth Interest Earned',
        text: 'You earned ₦125.50 interest on your OWealth balance today.',
        receivedAt: 2100,
      },
      opaySource,
    );
    expect(earned).toMatchObject({
      direction: 'credit',
      kind: 'income',
      candidate: {
        sourceName: 'OWealth Interest Earned',
        amount: 125.5,
        currency: 'NGN',
        note: 'Detected from OPay',
      },
    });

    const creditedToBalance = parseAutoCaptureDetection(
      {
        id: 'opay-owealth-2',
        packageName: opaySource.packageName,
        title: 'OWealth Interest Earned',
        text: '₦125.50 interest has been credited to your OWealth balance.',
        receivedAt: 2110,
      },
      opaySource,
    );
    expect(creditedToBalance).toMatchObject({
      direction: 'credit',
      kind: 'income',
      candidate: { sourceName: 'OWealth Interest Earned', amount: 125.5, currency: 'NGN' },
    });
  });

  it('filters out non-transaction promos even for registry packages like OPay', () => {
    const promos: { id: string; title: string; text: string }[] = [
      {
        id: 'promo-loan-limit',
        title: 'Loan Limit Increased',
        text: 'You are eligible for up to ₦500,000 loan limit at EaseMoni. Apply now!',
      },
      {
        id: 'promo-credit-limit',
        title: 'Credit Limit Unlocked',
        text: 'Unlock ₦150,000 credit limit from Okash today. Apply now!',
      },
      {
        id: 'promo-black-friday',
        title: 'Black Friday Cashback',
        text: 'Get up to ₦2,000 cashback at MegaStore when you pay with OPay!',
      },
      {
        id: 'promo-referral',
        title: 'Invite & Earn',
        text: 'Invite friends to OPay and earn ₦800 referral bonus today!',
      },
      {
        id: 'promo-daily-quota',
        title: 'Daily Quota Alert',
        text: 'Claim your ₦5,000 daily quota bonus on OWealth savings before midnight!',
      },
      {
        id: 'promo-sms-opt-in',
        title: 'SMS Alerts',
        text: 'Activate SMS alerts for ₦4 per SMS at OPay to track your account.',
      },
    ];

    for (const promo of promos) {
      expect(isNonTransactionPromo(`${promo.title}\n${promo.text}`)).toBe(true);
      const input: NativeAutoCaptureNotification = {
        id: promo.id,
        packageName: opaySource.packageName,
        title: promo.title,
        text: promo.text,
        receivedAt: 2500,
      };
      expect(parseAutoCaptureDetection(input, opaySource)).toBeNull();
      expect(parseNotificationCandidate(input, opaySource)).toBeNull();
    }
  });

  it('redacts Acc:, URLs, and 16-digit ref IDs in long (>280 char) SMS instead of dropping the alert', () => {
    const longText = [
      'Debit Alert',
      'Amt: NGN45,000.00',
      'Acc: 001****890',
      'Desc: NIP/TRANSFER TO SOLAR ENERGY SUPPLIES LAGOS BRANCH FOR MONTHLY INVERTER MAINTENANCE',
      'Ref: 000013261202142299',
      'Date: 02-Dec-2026 16:45',
      'Avail Bal: NGN320,450.00',
      'Total: NGN320,450.00',
      'For enquiries visit https://bank.example/support or www.bank.example/help',
    ].join('\n');
    expect(longText.length).toBeGreaterThan(280);
    expect(longText.length).toBeLessThan(1200);

    const sanitized = sanitizeNativeNotification({
      id: 'long-sms-1',
      packageName: mmsSource.packageName,
      title: 'AccessBank',
      text: longText,
      receivedAt: 3000,
    });
    expect(sanitized).not.toBeNull();
    expect(sanitized?.text).not.toContain('001****890');
    expect(sanitized?.text).not.toContain('000013261202142299');
    expect(sanitized?.text).not.toContain('https://');
    expect(sanitized?.text).not.toContain('www.');

    const detected = parseAutoCaptureDetection(sanitized!, mmsSource);
    expect(detected).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: {
        merchant: 'SOLAR ENERGY SUPPLIES LAGOS BRANCH FOR MONTHLY INVERTER MAINTENANCE',
        amount: 45000,
        currency: 'NGN',
      },
    });
    expect(JSON.stringify(detected)).not.toContain('001****890');
    expect(JSON.stringify(detected)).not.toContain('000013261202142299');
  });

  it('uses safe merchant fallback for clear debit/credit transactions lacking Desc:/Des: and at/to/from', () => {
    const genericTitleDebit = parseAutoCaptureDetection(
      {
        id: 'fallback-generic-title',
        packageName: opaySource.packageName,
        title: 'Debit Alert',
        text: 'Your account was debited ₦7,500.00.',
        receivedAt: 4000,
      },
      opaySource,
    );
    expect(genericTitleDebit).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'OPay', amount: 7500, currency: 'NGN' },
    });

    const specificTitleDebit = parseAutoCaptureDetection(
      {
        id: 'fallback-specific-title',
        packageName: mmsSource.packageName,
        title: 'AccessBank',
        text: 'Debit\nAmt: NGN9,000.00\nAcc: 001****890\nDate: 02-Dec-2026\nAvail Bal: NGN50,000.00',
        receivedAt: 4010,
      },
      mmsSource,
    );
    expect(specificTitleDebit).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'AccessBank', amount: 9000, currency: 'NGN' },
    });

    const missingTitleDebit = parseAutoCaptureDetection(
      {
        id: 'fallback-missing-title',
        packageName: gtbankSource.packageName,
        text: 'Debit Alert: NGN 3,200.00 withdrawn.',
        receivedAt: 4020,
      },
      gtbankSource,
    );
    expect(missingTitleDebit).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'GTBank', amount: 3200, currency: 'NGN' },
    });

    const ambiguousWithoutMerchant = parseAutoCaptureDetection(
      {
        id: 'no-fallback-ambiguous',
        packageName: opaySource.packageName,
        text: 'NGN 5,000 balance update.',
        receivedAt: 4030,
      },
      opaySource,
    );
    expect(ambiguousWithoutMerchant).toBeNull();
  });
});

// Phase 20 D1 pins using fully anonymized fixtures (zero real personal names
// or real account numbers).
describe('phase 20 precision bare-N, excluded packages, telecom filter, and fallback gate', () => {
  const mmsSource: AutoCaptureSourceDescriptor = {
    id: 'com.android.mms', packageName: 'com.android.mms', displayName: 'Messages', status: 'active',
  };
  const googleMessagesSource: AutoCaptureSourceDescriptor = {
    id: 'com.google.android.apps.messaging',
    packageName: 'com.google.android.apps.messaging',
    displayName: 'messaging',
    status: 'active',
  };
  const gmailSource: AutoCaptureSourceDescriptor = {
    id: 'com.google.android.gm', packageName: 'com.google.android.gm', displayName: 'gm', status: 'active',
  };
  const geegpaySource: AutoCaptureSourceDescriptor = {
    id: 'co.raenest.geegpay', packageName: 'co.raenest.geegpay', displayName: 'geegpay', status: 'active',
  };

  it('excludes all non-financial packages and prefixes while allowing SMS, Gmail, registry banks, and unlisted fintechs', () => {
    const blockedPackages = [
      'com.whatsapp',
      'com.whatsapp.w4b',
      'org.telegram.messenger',
      'org.telegram.messenger.web',
      'com.facebook.orca',
      'com.facebook.katana',
      'com.facebook.lite',
      'com.instagram.android',
      'com.twitter.android',
      'com.snapchat.android',
      'com.discord',
      'com.zhiliaoapp.musically',
      'com.ss.android.ugc.trill',
      'com.linkedin.android',
      'com.reddit.frontpage',
      'com.viber.voip',
      'com.skype.raider',
      'com.imo.android.imoim',
      'com.imoapp.myimoapp',
      'jp.naver.line.android',
      'com.tencent.mm',
      'com.Slack',
      'com.slack',
      'com.microsoft.teams',
      'us.zoom.videomeetings',
      'com.android.chrome',
      'com.brave.browser',
      'org.mozilla.firefox',
      'com.microsoft.emmx',
      'com.opera.browser',
      'com.mi.globalbrowser',
      'com.spotify.music',
      'com.google.android.youtube',
      'com.google.android.apps.youtube.music',
      'com.netflix.mediaclient',
      'com.duolingo',
      'com.transsion.healthifit',
      'android',
      'com.android.systemui',
      'com.android.settings',
      'com.android.vending',
      'com.google.android.gms',
      'com.google.android.googlequicksearchbox',
      'com.google.android.apps.photos',
      'com.google.android.dialer',
      'com.android.incallui',
      'ng.mtn.nextgen',
      'com.airtel.africa.selfcare',
      'com.xiaomi.mipicks',
      'com.xiaomi.account',
      'com.miui.securitycenter',
      'com.miui.weather2',
    ];
    for (const pkg of blockedPackages) {
      expect(isExcludedAutoCapturePackage(pkg)).toBe(true);
    }
    expect(EXCLUDED_AUTO_CAPTURE_PACKAGES.size).toBe(47);
    expect(EXCLUDED_AUTO_CAPTURE_PACKAGE_PREFIXES).toEqual(['com.xiaomi.', 'com.miui.']);

    const allowedPackages = [
      'com.android.mms',
      'com.google.android.apps.messaging',
      'com.samsung.android.messaging',
      'com.google.android.gm',
      'co.raenest.geegpay',
      'com.google.android.apps.walletnfcrel',
      'com.chase.sig.android',
      'com.paypal.android.p2pmobile',
      'com.squareup.cash',
      'com.accessbank.nextgen',
      'com.firstbank.firstmobile',
      'com.gtbank.gtworldv1',
      'com.uba.vericash',
      'com.ubanquity.redd.uba',
      'com.zenithBank.eazymoney',
      'com.interswitchng.www',
      'com.appzonegroup.fcmb',
      'com.ceva.ubmobile.stallion',
      'com.sterlingng.sterlingmobile',
      'com.wemabank.alat.prod',
      'com.StanbicMobile',
      'com.app.ecobank',
      'com.ecobank.mobileapp5',
      'team.opay.pay',
      'com.transsnet.palmpay',
      'com.moniepoint.personal',
      'com.moniepoint.business',
      'com.kudabank.app',
      'com.lenddo.mobile.paylater',
      'ng.com.fairmoney.fairmoney',
      'com.mypaga.customer',
      'com.chippercash',
      'com.vfd.app',
      '',
      '   ',
    ];
    for (const pkg of allowedPackages) {
      expect(isExcludedAutoCapturePackage(pkg)).toBe(false);
    }
  });

  it('rejects excluded chat, social, browser, telecom, and Xiaomi packages across all parser entry points', () => {
    const excludedExamples = [
      { packageName: 'com.whatsapp', title: 'Alex Benson', text: 'I paid you in 5 mins, also Debit Alert Amt: NGN 5,000.00 at City Mart.' },
      { packageName: 'org.telegram.messenger', title: 'Channel', text: 'Debit Alert: NGN 10,000 spent at Mega Store.' },
      { packageName: 'com.facebook.orca', title: 'Sam Obi', text: 'Sent N5,000 to City Mart.' },
      { packageName: 'com.twitter.android', title: 'X', text: 'Win 500 or get paid $200 from sponsor.' },
      { packageName: 'com.android.chrome', title: 'Download complete', text: 'Payment Successful: $42.00 paid at Web Shop.' },
      { packageName: 'ng.mtn.nextgen', title: 'myMTN', text: 'You paid N1,500 at MTN Data Store.' },
      { packageName: 'com.airtel.africa.selfcare', title: 'MyAirtel', text: 'Debit Alert: N1,000 spent at Airtel.' },
      { packageName: 'com.xiaomi.mipicks', title: 'GetApps', text: 'Paid $5.00 at Store.' },
      { packageName: 'com.miui.securitycenter', title: 'Security', text: 'Data usage alert: paid N500 at Carrier.' },
    ];

    const adapter = fakeAdapter();
    const emitted: unknown[] = [];
    const sourceAdapter = createParsedAutoCaptureSource(
      adapter,
      createNotificationParser(parseNotificationCandidate),
      [opaySource],
    );
    sourceAdapter.setLifecycle?.(true, 'granted');
    sourceAdapter.subscribe(event => emitted.push(event));

    for (const item of excludedExamples) {
      const descriptor: AutoCaptureSourceDescriptor = {
        id: item.packageName,
        packageName: item.packageName,
        displayName: item.packageName,
        status: 'active',
      };
      const notif: NativeAutoCaptureNotification = {
        id: `excl-${item.packageName}`,
        packageName: item.packageName,
        title: item.title,
        text: item.text,
        receivedAt: 5000,
      };
      expect(parseNotificationCandidate(notif, descriptor)).toBeNull();
      expect(parseAutoCaptureDetection(notif, descriptor)).toBeNull();
      adapter.emit(notif);
    }

    expect(emitted).toHaveLength(0);
  });

  it('never parses lowercase n phrases, word-suffix N, or non-currency units as Naira', () => {
    const falsePositives = [
      'I will pay you in 5 mins at City Cafe.',
      'Transfer sent on 12th to Alex Benson.',
      'Your refund will be credited within 24 hours from Support.',
      'We paid even 100 guests at the hall.',
      'You can win 500 rewards from the raffle.',
      'PAID IN 5 MINS AT CITY CAFE.',
      'TRANSFER SENT ON 12TH TO ALEX BENSON.',
      'CREDITED WITHIN 24 HOURS FROM SUPPORT.',
      'PAID EVEN 100 AT EVENT.',
      'WIN 500 AT DRAW.',
      'Debit Alert: n5,000 spent at City Mart.',
      'Debit Alert: N 500MB spent at Network.',
      'Debit Alert: N 2.5 GB paid at Carrier.',
      'Debit Alert: N 100KB spent at App.',
      'Debit Alert: N 1TB paid at Cloud.',
      'Debit Alert: N 5 mins paid at Desk.',
      'Debit Alert: N 1 min paid at Desk.',
      'Debit Alert: N 2 hrs paid at Garage.',
      'Debit Alert: N 1 hr paid at Garage.',
      'Debit Alert: N 24 hours paid at Hotel.',
      'Debit Alert: N 7 days paid at Gym.',
      'Debit Alert: N 2 weeks paid at Club.',
      'Debit Alert: N 6 months paid at Gym.',
      'Debit Alert: N 2 years paid at Plan.',
      'Debit Alert: N 50% paid at Store.',
      'Debit Alert: N 15 km paid at Rider.',
      'Debit Alert: N 5 kg paid at Market.',
      'Debit Alert: N 12th paid at Office.',
      'Debit Alert: Amount: 500MB paid at Carrier.',
      'Debit Alert: 500 Europe paid at Travel Agency.',
    ];

    for (const [idx, text] of falsePositives.entries()) {
      const notif: NativeAutoCaptureNotification = {
        id: `fp-bare-n-${idx}`,
        packageName: mmsSource.packageName,
        title: 'Messages',
        text,
        receivedAt: 5100 + idx,
      };
      expect(parseAutoCaptureDetection(notif, mmsSource)).toBeNull();
      expect(parseNotificationCandidate(notif, mmsSource)).toBeNull();
    }
  });

  it('enforces currency boundaries in inferCurrency and suffix amounts without breaking valid transactions', () => {
    const euroWordUsd = parseAutoCaptureDetection(
      {
        id: 'usd-euro-mart',
        packageName: source.packageName,
        text: 'Debit Alert: $50.00 spent at Euro Mart.',
        receivedAt: 5200,
      },
      source,
    );
    expect(euroWordUsd).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'Euro Mart', amount: 50, currency: 'USD' },
    });

    const suffixBeforeTimeWord = parseAutoCaptureDetection(
      {
        id: 'suffix-usd-hours',
        packageName: source.packageName,
        text: 'You paid 500 USD hours ago at City Mart.',
        receivedAt: 5210,
      },
      source,
    );
    expect(suffixBeforeTimeWord).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'City Mart', amount: 500, currency: 'USD' },
    });

    const bareNBeforeBalance = parseAutoCaptureDetection(
      {
        id: 'bare-n-before-bal',
        packageName: mmsSource.packageName,
        title: 'GTBank',
        text: 'Debit: N5,000 spent at Ebeano. Bal: NGN 50,000.00',
        receivedAt: 5220,
      },
      mmsSource,
    );
    expect(bareNBeforeBalance).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'Ebeano', amount: 5000, currency: 'NGN' },
    });

    const explicitAmtBareN = parseAutoCaptureDetection(
      {
        id: 'explicit-amt-bare-n',
        packageName: mmsSource.packageName,
        title: 'AccessBank',
        text: 'Debit Alert Amt: N5,000.00 Bal: NGN 45,000.00',
        receivedAt: 5230,
      },
      mmsSource,
    );
    expect(explicitAmtBareN).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'AccessBank', amount: 5000, currency: 'NGN' },
    });
  });

  it('rejects telecom promo/data-usage SMS senders and MB/GB usage summaries while allowing real bank data purchases', () => {
    const telecomSenders = ['MTNN', 'Airtel', 'Airtel-EODN', 'AirtelCyber', 'Glo', '9mobile', 'OPayBonus'];
    for (const sender of telecomSenders) {
      const notif: NativeAutoCaptureNotification = {
        id: `telecom-sender-${sender}`,
        packageName: googleMessagesSource.packageName,
        title: sender,
        text: 'Debit Alert: You paid N500 at Data Store. Avail Bal: NGN 2,000.00',
        receivedAt: 5300,
      };
      expect(parseAutoCaptureDetection(notif, googleMessagesSource)).toBeNull();
      expect(parseNotificationCandidate(notif, googleMessagesSource)).toBeNull();
    }

    const dataUsageBodies = [
      'Your daily data usage is 1.5GB. Remaining data balance: 450MB. Renew with N1,000 at SelfCare.',
      'Dear customer, you used 500MB today. Your data balance is 1.2GB. Reply STOP to opt out.',
      'MB/GB usage alert: 850MB used. Paid N500 at Carrier.',
      'You spent 250MB today. Remaining data: 1.25GB. Top up N500 at Portal.',
    ];
    for (const [idx, text] of dataUsageBodies.entries()) {
      const notif: NativeAutoCaptureNotification = {
        id: `data-usage-${idx}`,
        packageName: mmsSource.packageName,
        text,
        receivedAt: 5350 + idx,
      };
      expect(parseAutoCaptureDetection(notif, mmsSource)).toBeNull();
      expect(parseNotificationCandidate(notif, mmsSource)).toBeNull();
    }

    const bankDataBundlePurchase = parseAutoCaptureDetection(
      {
        id: 'bank-data-purchase',
        packageName: mmsSource.packageName,
        title: 'AccessBank',
        text: [
          'Debit',
          'Amt: NGN1,500.00',
          'Acc: 001****890',
          'Desc: MTN 2GB DATA BUNDLE',
          'Date: 03-Dec-2026 09:15',
          'Avail Bal: NGN50,000.00',
        ].join('\n'),
        receivedAt: 5390,
      },
      mmsSource,
    );
    expect(bankDataBundlePurchase).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'MTN 2GB DATA BUNDLE', amount: 1500, currency: 'NGN' },
    });
  });

  it('restricts non-registry fallback names to structured bank alerts and passes real bank and unlisted fintech alerts', () => {
    const casualSms = parseAutoCaptureDetection(
      {
        id: 'casual-sms-prose',
        packageName: mmsSource.packageName,
        title: 'Alex Benson',
        text: 'I paid N5,000 yesterday.',
        receivedAt: 5400,
      },
      mmsSource,
    );
    expect(casualSms).toBeNull();

    const casualUnknownApp = parseAutoCaptureDetection(
      {
        id: 'casual-unknown-chat',
        packageName: 'com.example.chatapp',
        title: 'Team Group',
        text: 'We spent $25 earlier today.',
        receivedAt: 5410,
      },
      { id: 'com.example.chatapp', packageName: 'com.example.chatapp', displayName: 'chatapp', status: 'active' },
    );
    expect(casualUnknownApp).toBeNull();

    const geegpayIncoming = parseAutoCaptureDetection(
      {
        id: 'geegpay-incoming',
        packageName: geegpaySource.packageName,
        title: 'Incoming Transfer',
        text: 'You received $500.00 from Acme Client.',
        receivedAt: 5420,
      },
      geegpaySource,
    );
    expect(geegpayIncoming).toMatchObject({
      direction: 'credit',
      kind: 'income',
      candidate: { sourceName: 'Acme Client', amount: 500, currency: 'USD', category: AUTO_CAPTURE_INCOME_CATEGORY },
    });

    const geegpayCardPayment = parseAutoCaptureDetection(
      {
        id: 'geegpay-card-payment',
        packageName: geegpaySource.packageName,
        title: 'Geegpay',
        text: 'Payment Successful: $49.99 debited from your USD card.',
        receivedAt: 5430,
      },
      geegpaySource,
    );
    expect(geegpayCardPayment).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'Geegpay', amount: 49.99, currency: 'USD' },
    });

    const gmailBankAlert = parseAutoCaptureDetection(
      {
        id: 'gmail-bank-alert',
        packageName: gmailSource.packageName,
        title: 'AccessBank Alert',
        text: 'Debit Alert\nAmt: NGN 8,500.00\nDesc: POS PURCHASE/MEGA MART\nAvail Bal: NGN 120,000.00',
        receivedAt: 5440,
      },
      gmailSource,
    );
    expect(gmailBankAlert).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'POS PURCHASE/MEGA MART', amount: 8500, currency: 'NGN' },
    });

    const anonymizedUbaCredit = parseAutoCaptureDetection(
      {
        id: 'uba-credit-anon',
        packageName: mmsSource.packageName,
        title: 'UBA',
        text: 'Txn:CR Ac:2XX..31X Amt:NGN 5,000.00 Des:TNF-ADAEZE OKAFOR/Transfer from ADAEZE OKAFOR Date:03-12-2026 08:57 Bal:NGN 24,500.00',
        receivedAt: 5450,
      },
      mmsSource,
    );
    expect(anonymizedUbaCredit).toMatchObject({
      direction: 'credit',
      kind: 'income',
      candidate: { sourceName: 'ADAEZE OKAFOR', amount: 5000, currency: 'NGN', category: AUTO_CAPTURE_INCOME_CATEGORY },
    });

    const opayIncoming = parseAutoCaptureDetection(
      {
        id: 'opay-incoming-p20',
        packageName: opaySource.packageName,
        title: 'Incoming Transfer Successful',
        text: 'CHIDI NWOSU has sent you ₦3,000.00.',
        receivedAt: 5460,
      },
      opaySource,
    );
    expect(opayIncoming).toMatchObject({
      direction: 'credit',
      kind: 'income',
      candidate: { sourceName: 'CHIDI NWOSU', amount: 3000, currency: 'NGN' },
    });

    const owealthInterest = parseAutoCaptureDetection(
      {
        id: 'opay-owealth-p20',
        packageName: opaySource.packageName,
        title: 'OWealth Interest Earned',
        text: 'You earned ₦85.20 interest on your OWealth balance today.',
        receivedAt: 5470,
      },
      opaySource,
    );
    expect(owealthInterest).toMatchObject({
      direction: 'credit',
      kind: 'income',
      candidate: { sourceName: 'OWealth Interest Earned', amount: 85.2, currency: 'NGN' },
    });

    const realBareNDebit = parseAutoCaptureDetection(
      {
        id: 'real-bare-n-debit',
        packageName: mmsSource.packageName,
        title: 'GTBank',
        text: 'Debit Alert: N5,000 spent at City Mart.',
        receivedAt: 5480,
      },
      mmsSource,
    );
    expect(realBareNDebit).toMatchObject({
      direction: 'debit',
      kind: 'expense',
      candidate: { merchant: 'City Mart', amount: 5000, currency: 'NGN' },
    });
  });
});
