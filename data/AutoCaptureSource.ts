import { v4 as uuid } from 'uuid';
import type {
  AutoCaptureCapability,
  AutoCaptureEvent,
  AutoCaptureEventSource,
  AutoCapturePermissionState,
  AutoCaptureSourceDescriptor,
  AutostartGuideEntry,
  CaptureCandidate,
  IncomeCandidate,
  NativeAutoCaptureNotification,
  NativeAutoCaptureSourceAdapter,
} from './contracts';
import { resolveUserCurrency } from '../utils/currency';

export type NotificationParseOutcome =
  | { status: 'parsed'; event: AutoCaptureEvent }
  | { status: 'ignored'; code: 'unsupported_source' | 'not_transaction' }
  | { status: 'failed'; code: 'invalid_notification' };

export interface NotificationParser {
  parse(notification: NativeAutoCaptureNotification, source: AutoCaptureSourceDescriptor): NotificationParseOutcome;
}

const UNAVAILABLE_REASON = 'Optional Android notification source is not installed';
const MAX_NOTIFICATION_TEXT = 1200;
const MAX_FALLBACK_TITLE_LENGTH = 60;
// Named registry (Phase 13, FR-22.2). One row per verified banking app; the
// package ID is the Play Store listing ID, never invented. Display names match
// the Kotlin supportedPackages plus displayNames exactly; QA verifies parity.
const ALLOWED_SOURCE_METADATA: Readonly<Record<string, { packageName: string; displayName: string }>> = Object.freeze({
  'google-wallet': { packageName: 'com.google.android.apps.walletnfcrel', displayName: 'Google Wallet' },
  chase: { packageName: 'com.chase.sig.android', displayName: 'Chase Mobile' },
  paypal: { packageName: 'com.paypal.android.p2pmobile', displayName: 'PayPal' },
  'cash-app': { packageName: 'com.squareup.cash', displayName: 'Cash App' },
  // Nigerian commercial banks (brief section 4, Play Store verified).
  'access-bank': { packageName: 'com.accessbank.nextgen', displayName: 'Access Bank' },
  'first-bank': { packageName: 'com.firstbank.firstmobile', displayName: 'First Bank' },
  gtbank: { packageName: 'com.gtbank.gtworldv1', displayName: 'GTBank' },
  uba: { packageName: 'com.uba.vericash', displayName: 'UBA' },
  'uba-mobile-app': { packageName: 'com.ubanquity.redd.uba', displayName: 'UBA Mobile App' },
  'zenith-bank': { packageName: 'com.zenithBank.eazymoney', displayName: 'Zenith Bank' },
  'fidelity-bank': { packageName: 'com.interswitchng.www', displayName: 'Fidelity Bank' },
  fcmb: { packageName: 'com.appzonegroup.fcmb', displayName: 'FCMB' },
  'union-bank': { packageName: 'com.ceva.ubmobile.stallion', displayName: 'Union Bank' },
  'sterling-bank': { packageName: 'com.sterlingng.sterlingmobile', displayName: 'Sterling Bank' },
  'wema-alat': { packageName: 'com.wemabank.alat.prod', displayName: 'ALAT by Wema' },
  'stanbic-ibtc': { packageName: 'com.StanbicMobile', displayName: 'Stanbic IBTC' },
  ecobank: { packageName: 'com.app.ecobank', displayName: 'Ecobank' },
  'ecobank-mobile': { packageName: 'com.ecobank.mobileapp5', displayName: 'Ecobank Mobile' },
  // Nigerian fintech (brief section 4, Play Store verified).
  opay: { packageName: 'team.opay.pay', displayName: 'OPay' },
  palmpay: { packageName: 'com.transsnet.palmpay', displayName: 'PalmPay' },
  moniepoint: { packageName: 'com.moniepoint.personal', displayName: 'Moniepoint' },
  'moniepoint-business': { packageName: 'com.moniepoint.business', displayName: 'Moniepoint Business' },
  kuda: { packageName: 'com.kudabank.app', displayName: 'Kuda' },
  carbon: { packageName: 'com.lenddo.mobile.paylater', displayName: 'Carbon' },
  fairmoney: { packageName: 'ng.com.fairmoney.fairmoney', displayName: 'FairMoney' },
  paga: { packageName: 'com.mypaga.customer', displayName: 'Paga' },
  'chipper-cash': { packageName: 'com.chippercash', displayName: 'Chipper Cash' },
  vbank: { packageName: 'com.vfd.app', displayName: 'Vbank' },
});

const REGISTRY_PACKAGE_NAMES: ReadonlySet<string> = new Set(
  Object.values(ALLOWED_SOURCE_METADATA).map(metadata => metadata.packageName),
);

export function isRegistryPackage(packageName: string): boolean {
  return REGISTRY_PACKAGE_NAMES.has(packageName);
}

// Phase 20 D1 non-financial package exclusions. Mirrors Kotlin exactly so chat,
// social, browser, media, learning, wellness, telecom, and OS system alerts
// never enter transaction parsing while SMS apps, Gmail, the 28 named banking
// registry packages, and unlisted fintech apps remain allowed.
export const EXCLUDED_AUTO_CAPTURE_PACKAGES: ReadonlySet<string> = new Set([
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
]);

export const EXCLUDED_AUTO_CAPTURE_PACKAGE_PREFIXES: readonly string[] = Object.freeze([
  'com.xiaomi.',
  'com.miui.',
]);

const EXCLUDED_AUTO_CAPTURE_PACKAGES_LOWER: ReadonlySet<string> = new Set(
  Array.from(EXCLUDED_AUTO_CAPTURE_PACKAGES, pkg => pkg.toLowerCase()),
);

export function isExcludedAutoCapturePackage(packageName: string): boolean {
  const normalized = packageName.trim().toLowerCase();
  if (!normalized) return false;
  if (EXCLUDED_AUTO_CAPTURE_PACKAGES_LOWER.has(normalized)) return true;
  return EXCLUDED_AUTO_CAPTURE_PACKAGE_PREFIXES.some(prefix => normalized.startsWith(prefix));
}

const NON_BANK_SMS_SENDER_PATTERN =
  /^(?:mtnn?|mtn[\s_-]+(?:ng|nigeria)|airtel(?:[\s_-]*(?:eodn|cyber|ng|nigeria|promo|bonus))?|glo(?:[\s_-]*(?:ng|world|promo))?|9mobile|opay[\s_-]*bonus)$/i;

const NON_BANK_SMS_BODY_PREFIX_PATTERN = /^(?:mtnn|airtel[\s_-]*(?:eodn|cyber)|opay[\s_-]*bonus)\s*:/i;

const DATA_USAGE_ALERT_PATTERN =
  /\b(?:data\s+usage|data\s+balance\b|remaining\s+data(?:\s+balance)?|(?:\d+(?:\.\d+)?\s*)?(?:kb|mb|gb|tb)(?:\/(?:kb|mb|gb|tb))?\s+(?:data\s+)?(?:used|usage|remaining|left|consumed|exhausted|balance)\b|(?:used|consumed|exhausted|spent)\s+\d+(?:\.\d+)?\s*(?:kb|mb|gb|tb)\b)/i;

const STRUCTURED_BANK_ALERT_PATTERN =
  /\b(?:amt|amount|des|desc(?:ription)?|narration|remarks?|bal(?:ance)?|av(?:ai)?l\.?\s*bal(?:ance)?|available\s+bal(?:ance)?)\s*:|\btxn\s*:\s*(?:dr|cr)\b|\b(?:debit|credit)\s+alert\b|\bincoming\s+transfer\b|\b(?:transfer|payment)\s+successful\b|\bwithdrawal\b|\binterest\s+earned\b/i;

function isNonBankSmsSender(title: string): boolean {
  return NON_BANK_SMS_SENDER_PATTERN.test(title.trim());
}

function isDataUsageAlert(text: string): boolean {
  return DATA_USAGE_ALERT_PATTERN.test(text);
}

function hasStructuredBankAlertShape(text: string): boolean {
  return STRUCTURED_BANK_ALERT_PATTERN.test(text);
}

// Shaped fallback gate (FR-SHNEW.1, brief section 4). A notification from a
// package outside the named registry parses only when its combined title plus
// text carries a debit or credit keyword plus a parseable amount plus a
// merchant. Stems cover the brief word families: debit covers debited, credit
// covers credited, transact covers transaction, pay covers paid and payment,
// receiv covers receive and received, withdraw covers withdrawal, spend covers
// spend while spent is listed outright, and balance counts only with the
// separately required amount (a balance alert with movement).
const SHAPED_KEYWORD_PATTERN = /\b(debit|credit|spend|spent|pay|receiv|sent|transfer|withdraw|deposit|transact|balance|interest\s+earned)\w*/i;

export function passesShapedGate(text: string): boolean {
  return SHAPED_KEYWORD_PATTERN.test(text);
}

// Phase 19 D1 + Phase 20 D1 promo filter. Runs even for named registry packages
// (such as team.opay.pay) so loan-limit offers, cashback deals, Black Friday or
// flash sales, referral invites, daily quota ads, opt-out nudges, and SMS-alert
// opt-in nudges are dropped when no executed transaction verb or alert header
// is present.
const PROMO_SIGNAL_PATTERN =
  /\b(?:loan\s+limit|credit\s+limit|borrow\s+up\s+to|instant\s+loan|loan\s+offer|pre-?approved\s+loan|eligible\s+for|cashback|black\s+friday|flash\s+(?:sale|promo|deal)|limited[\s-]+time\s+(?:offer|deal|promo)|special\s+(?:offer|deal|promo)|promo(?:tion)?|invite\s+(?:your\s+)?friends?|refer\s+(?:a\s+)?friend|referral\s+bonus|daily\s+quota|bonus\s+quota|quota\s+(?:remaining|left|alert)|target\s+savings|activate\s+sms\s+alerts?|subscribe\s+(?:for|to)\s+sms\s+alerts?|enable\s+sms\s+(?:alerts?|notifications?)|turn\s+on\s+sms\s+alerts?|sms\s+alert\s+service|opt[\s-]+in\s+(?:for|to)\s+sms|opt[\s-]+out|win\s+up\s+to|get\s+up\s+to|enjoy\s+up\s+to|earn\s+up\s+to|apply\s+now|claim\s+(?:your\s+)?(?:bonus|reward|quota|offer)|off\s+your\s+next|bonus\s+on\s+your\s+next|discount\s+of)\b/i;

const EXECUTED_TRANSACTION_PATTERN =
  /\btxn\s*:\s*(?:dr|cr)\b|\b(?:amt|amount)\s*:|\b(?:debit|credit)\s+alert\b|\b(?:debited|credited)\b|\bincoming\s+transfer\b|\b(?:transfer|payment|withdrawal|purchase)\s+successful\b|\binterest\s+earned\b|\b(?:has\s+)?sent\s+you\b|\byou\s+(?:sent|paid|spent|received|withdrew|made\s+a\b)|\b(?:paid|spent|sent|received|withdrawn|withdrawal|charged)\b|(?:^|\n)\s*(?:debit|credit)(?!\s+(?:limit|score|card|offer|facility|promo|line))\b/i;

export function isNonTransactionPromo(text: string): boolean {
  return PROMO_SIGNAL_PATTERN.test(text) && !EXECUTED_TRANSACTION_PATTERN.test(text);
}

class UnavailableAutoCaptureSourceAdapter implements NativeAutoCaptureSourceAdapter {
  readonly capability: AutoCaptureCapability;
  readonly platform: 'android' | 'ios';

  constructor(platform: 'android' | 'ios') {
    this.platform = platform;
    this.capability = platform === 'ios' ? 'unsupported' : 'unavailable';
  }

  async getPermissionState(): Promise<AutoCapturePermissionState> {
    return { status: 'unsupported', canRequest: false };
  }

  async getSupportedSources(): Promise<AutoCaptureSourceDescriptor[]> { return []; }
  subscribe(): () => void { return () => undefined; }
  async openSystemSettings(): Promise<void> { return undefined; }

  // Honest fallback where the native guard has no meaning: exemption never
  // claimed, guard never reported running, battery screen is a no op.
  async getBatteryExemption(): Promise<{ exempt: boolean }> { return { exempt: false }; }
  async getGuardState(): Promise<{ running: boolean; captureEnabled: boolean; listenerGranted: boolean }> {
    return { running: false, captureEnabled: false, listenerGranted: false };
  }
  async openBatterySettings(): Promise<void> { return undefined; }

  // Phase 14 M2 honest fallbacks where the native alert has no meaning: the
  // device ping is never posted, the drain is always empty, and no listener
  // is ever registered, so iOS and Expo Go keep inbox only behavior.
  async showDetectionAlert(): Promise<{ posted: boolean }> { return { posted: false }; }
  async cancelDetectionAlert(): Promise<void> { return undefined; }
  subscribeAlertActions(): () => void { return () => undefined; }
  async consumePendingAlertAction(): Promise<null> { return null; }
  async consumePendingNativeDetections(): Promise<null> { return null; }
  async openAutostartSettings(): Promise<boolean> { return false; }
}

export function createOptionalAutoCaptureSourceAdapter(
  platform: 'android' | 'ios',
  nativeAdapter?: NativeAutoCaptureSourceAdapter,
): NativeAutoCaptureSourceAdapter {
  if (platform !== 'android') return new UnavailableAutoCaptureSourceAdapter(platform);
  return nativeAdapter ?? new UnavailableAutoCaptureSourceAdapter(platform);
}

export function filterSupportedSources(
  sources: AutoCaptureSourceDescriptor[],
  packageNames: ReadonlySet<string>,
): AutoCaptureSourceDescriptor[] {
  // Allowlist gate with honest status pass through (FR-22.2). An unknown id
  // never invents a friendly name, a package mismatch never passes, and the
  // status Mobile supplies (active or not_detected) is preserved so S-22 can
  // render Not detected. Shaped fallback packages carry no registry row and
  // need none: they never reach this filter with a fabricated id.
  return sources.flatMap(source => {
    const metadata = ALLOWED_SOURCE_METADATA[source.id];
    if (!metadata || metadata.packageName !== source.packageName || !packageNames.has(source.packageName)) return [];
    return [{ id: source.id, packageName: metadata.packageName, displayName: metadata.displayName, status: source.status }];
  });
}

export function createNotificationParser(
  parse: (notification: NativeAutoCaptureNotification, source: AutoCaptureSourceDescriptor) => CaptureCandidate | null,
): NotificationParser {
  return {
    parse(notification, source) {
      const safe = sanitizeNativeNotification(notification);
      if (!safe) return { status: 'failed', code: 'invalid_notification' };
      const candidate = parse(safe, source);
      if (!candidate) return { status: 'ignored', code: 'not_transaction' };
      return { status: 'parsed', event: { id: safe.id || uuid(), receivedAt: safe.receivedAt, candidate } };
    },
  };
}

export function createParsedAutoCaptureSource(
  adapter: NativeAutoCaptureSourceAdapter,
  parser: NotificationParser,
  sources: AutoCaptureSourceDescriptor[],
): AutoCaptureEventSource {
  const supported = filterSupportedSources(sources, new Set(sources.map(source => source.packageName)));
  // Only an active source can emit: not_detected rows pass through the filter
  // above for S-22 rendering but never join the subscription map.
  const activeSources = supported.filter(source => source.status === 'active');
  const byPackage = new Map(activeSources.map(source => [source.packageName, source]));
  let lifecycleEnabled = false;
  let unsubscribe: (() => void) | null = null;
  return {
    capability: adapter.capability,
    setLifecycle(enabled, permission) {
      lifecycleEnabled = enabled && permission === 'granted';
      adapter.setLifecycle?.(enabled, permission);
      if (!lifecycleEnabled) unsubscribe?.();
    },
    subscribe(listener) {
      if (!lifecycleEnabled) return () => undefined;
      // Single pipeline (FR-SHNEW.2): one notification yields at most one
      // draft. A named registry package resolves to its descriptor; any other
      // package gets a synthetic descriptor carrying its real package name
      // (no invented friendly name) so the same parse call applies the shaped
      // gate to it. The registry match and the shape match are OR conditions
      // inside parseNotificationCandidate, never two pipelines.
      unsubscribe = adapter.subscribe(notification => {
        if (!lifecycleEnabled) return;
        if (isExcludedAutoCapturePackage(notification.packageName)) return;
        const safe = sanitizeNativeNotification(notification);
        if (!safe || isExcludedAutoCapturePackage(safe.packageName)) return;
        const source = byPackage.get(safe.packageName) ?? {
          id: safe.packageName,
          packageName: safe.packageName,
          displayName: resolveSourceDisplayName(safe.packageName),
          status: 'active' as const,
        };
        const outcome = parser.parse(safe, source);
        if (outcome.status === 'parsed') listener(outcome.event);
      });
      return () => {
        unsubscribe?.();
        unsubscribe = null;
      };
    },
  };
}

// Amount core: thousands-grouped first (5,000 or 12,500.00), then a plain
// integer or dot-decimal, then a comma-decimal. Order matters so a grouped
// value is never truncated to its leading digits.
const AMOUNT_CORE = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?|\d+,\d{1,2}`;
// Currency tokens use non-letter boundaries and keep uppercase bare N strictly
// case-sensitive so English words ending in n ("in 5 mins", "on 12th",
// "within 24 hours", "even 100", "win 500") never parse as Naira.
const CURRENCY_PREFIX = String.raw`(?:[$€£₦]|(?<![A-Za-z])(?:USD|EUR|GBP|NGN)(?![A-Za-z]))`;
const CURRENCY_SUFFIX = String.raw`(?:[$€£₦]|(?<![A-Za-z])(?:USD|EUR|GBP|NGN)(?![A-Za-z]))`;
const BARE_N_PREFIX = String.raw`(?<![A-Za-z])N(?=\s*\d)`;
const AMOUNT_END_GUARD = String.raw`(?!\d|[.,]\d)`;

const PREFIX_AMOUNT_PATTERN = new RegExp(`${CURRENCY_PREFIX}\\s*(${AMOUNT_CORE})${AMOUNT_END_GUARD}`, 'gi');
const BARE_N_AMOUNT_PATTERN = new RegExp(`${BARE_N_PREFIX}\\s*(${AMOUNT_CORE})${AMOUNT_END_GUARD}`, 'g');
const SUFFIX_AMOUNT_PATTERN = new RegExp(`(?<!\\d)(?<!\\d[.,])(${AMOUNT_CORE})${AMOUNT_END_GUARD}\\s*${CURRENCY_SUFFIX}`, 'gi');
const EXPLICIT_AMT_FIELD_PATTERN = new RegExp(
  `\\b(?:amt|amount)\\s*:\\s*(?:${CURRENCY_PREFIX}\\s*)?(${AMOUNT_CORE})${AMOUNT_END_GUARD}`,
  'gi',
);
const EXPLICIT_AMT_BARE_N_PATTERN = new RegExp(
  `\\b(?:[Aa][Mm][Tt]|[Aa][Mm][Oo][Uu][Nn][Tt])\\s*:\\s*${BARE_N_PREFIX}\\s*(${AMOUNT_CORE})${AMOUNT_END_GUARD}`,
  'g',
);
const NON_CURRENCY_UNIT_AFTER_PATTERN =
  /^(?:\s*(?:(?:MB|GB|KB|TB|mins?|hrs?|hours?|days?|weeks?|months?|years?|km|kg)(?![A-Za-z])|%)|(?:st|nd|rd|th)(?![A-Za-z]))/i;
// Merchant follows at, to, or from as whole words, so a syllable inside a name
// can never split it. Trailing context starting with on, with, or using, or a
// sentence boundary, ends the capture.
const MERCHANT_PATTERN = /\b(?:at|to|from)\b\s+([^.;|]+?)(?:\s+(?:on|with|using)\b|[.;|]|$)/i;

// Phase 16 D1 + Phase 19 D1 direction plus Nigerian field parsing plus friendly
// names (brief section 4, FR-SHNEW.1, FR-SHNEW.2, FR-SHNEW.4). One shared
// extractor set serves both the legacy expense parse below and the directed
// parse, so there is exactly one merchant implementation, never two.
export type AutoCaptureDirection = 'debit' | 'credit' | 'ambiguous';

export type ParsedAutoCaptureDetection =
  | { direction: 'debit' | 'ambiguous'; kind: 'expense'; candidate: CaptureCandidate }
  | { direction: 'credit'; kind: 'income'; candidate: IncomeCandidate };

// Income fallback category. Matches the income.category schema default from
// migration 5 and the expense fallback the parser already uses, so an
// unremembered auto-capture never invents a category name.
export const AUTO_CAPTURE_INCOME_CATEGORY = 'other';

// Incoming credit patterns must resolve before generic `\bsent\b` debit
// matching so OPay alerts like "Incoming Transfer Successful: SENDER has sent
// you ..." always route to credit/income rather than debit/expense.
const INCOMING_CREDIT_PATTERN =
  /\bincoming\s+transfer\b|\b(?:has\s+)?sent\s+you\b|\breceived\s+from\b|\bcredit\s+alert\b|\binterest\s+earned\b/i;
const EXPLICIT_DEBIT_PATTERN =
  /\btxn\s*:\s*dr\b|\bdebit(?:ed)?\b(?!\s+card\s+(?:offer|promo|deal|application))|\bpaid\b|\bspent\b|\bwithdraw(?:n|al)?\b/i;
const DEBIT_SIGNAL_PATTERN =
  /\btxn\s*:\s*dr\b|\bdebit(?:ed)?\b(?!\s+card\s+(?:offer|promo|deal|application))|\bsent\b(?!\s+you\b)|\bpaid\b|\bspent\b|\bwithdraw(?:n|al)?\b/i;
const CREDIT_SIGNAL_PATTERN =
  /\btxn\s*:\s*cr\b|\bcredit(?:\s+alert|ed)?\b(?!\s+(?:limit|score|card|offer|facility|line))|\bincoming\s+transfer\b|\b(?:has\s+)?sent\s+you\b|\breceived(?:\s+from)?\b|\binterest\s+earned\b/i;

export function detectTransferDirection(text: string): AutoCaptureDirection {
  const hasIncomingCredit = INCOMING_CREDIT_PATTERN.test(text);
  const hasExplicitDebit = EXPLICIT_DEBIT_PATTERN.test(text);
  if (hasIncomingCredit && !hasExplicitDebit) return 'credit';
  const debit = DEBIT_SIGNAL_PATTERN.test(text);
  const credit = CREDIT_SIGNAL_PATTERN.test(text);
  if (debit && !credit) return 'debit';
  if (credit && !debit) return 'credit';
  return 'ambiguous';
}

// Nigerian bank SMS shape across both single-line and multi-line alerts.
// Supports Desc:, Des:, Narration:, and Remarks: and stops before the next
// structured field label (Amt:, Acc:, Date:, Time:, Avail Bal:, Total:, etc.).
const DES_FIELD_PATTERN =
  /\b(?:desc(?:ription)?|des|narration|remarks?)\s*:\s*([\s\S]*?)(?=\b(?:acc(?:ount)?|acct|amt|amount|avail\.?\s*bal(?:ance)?|avl\.?\s*bal(?:ance)?|available\s+bal(?:ance)?|ledger\s+bal(?:ance)?|bal(?:ance)?|total(?:\s+bal(?:ance)?)?|date|txn|time|ref(?:erence)?|narration|remarks?|desc(?:ription)?|des|ac)\s*:|$)/i;

const EXPLICIT_AMOUNT_OR_BAL_PATTERN =
  /\b(?:amt|amount|bal(?:ance)?|av(?:ai)?l\.?\s*bal(?:ance)?|available\s+bal(?:ance)?|ledger\s+bal(?:ance)?)\s*:/i;

const DIAL_CLAUSE_PATTERN = /\bDial\s*\*[\d*]*(?:\*[\d*]+)*#?[^\n;|]*/gi;
const TO_CANCEL_CLAUSE_PATTERN = /\bto\s+cancel\s+SMS\s+Alerts?[^\n;|]*/gi;
const CANCEL_CLAUSE_PATTERN = /\bcancel\s+SMS\s+Alerts?[^\n;|]*/gi;
const LOAN_CLAUSE_PATTERN = /\bLoan\?[^\n;|]*/gi;
const TRAILING_PROMO_SENTENCE_PATTERN =
  /\b(?:(?:get|enjoy|earn|win|claim|grab|unlock)\s+(?:up\s+to\b|instant\b|free\b|extra\b|more\b|\d+%|(?:a|your)\s+(?:bonus|reward|cashback|discount|quota)\b|(?:[$€£₦]|NGN|USD|EUR|GBP)\s*\d)|(?:invite|refer)\s+(?:your\s+)?(?:friends?|a\s+friend)\b|(?:tap|click)\s+(?:here\s+)?to\s+(?:claim|get|enjoy|win|earn|activate|apply|view|subscribe)\b|for\s+(?:enquiries|inquiries|help|support|complaints)\b|thank\s+you\s+for\s+(?:banking|choosing|using)\b)[^.\n|!]*[.!]?/gi;

const SENT_YOU_SENDER_PATTERN = /(?:^|[.\n|])\s*([^.\n|]{1,80}?)\s+(?:has\s+)?sent\s+you\b/i;
const LEADING_ALERT_HEADER_PATTERN =
  /^(?:incoming\s+transfer(?:\s+successful)?|credit\s+alert|debit\s+alert|transfer\s+alert|transaction\s+alert|payment\s+received)\s*[:\-|]?\s*/i;
const SELF_ACCOUNT_PHRASE_PATTERN =
  /^(?:your|my)\s+(?:[\w-]+\s+)?(?:account|acct|card|wallet|balance|savings|bank)\b/i;
const GENERIC_NOTIFICATION_TITLE_PATTERN =
  /^(?:(?:debit|credit|transaction|transfer|incoming\s+transfer|outgoing\s+transfer|payment|withdrawal|account|bank|balance|sms)\s*(?:alert|notification|successful|received|sent|message|update)?|alert|notification|new\s+messages?|messages?)[!.:]*$/i;

// Leading grouped-thread prefix emitted by Xiaomi/Android Messages when a
// sender thread holds multiple unread SMS (for example "12 messages | ").
const GROUPED_THREAD_PREFIX_PATTERN = /^\s*\d+\s+(?:(?:new|unread)\s+)?messages?\s*(?:\||:|\u2022|-)\s*/i;
const URL_PATTERN = /(?:https?:\/\/|www\.)\S+/gi;
const ACCOUNT_CARD_IDENTIFIER_PATTERN =
  /\b(?:(?:card|account|acct|acc)[ \t]*(?:(?:ending(?:[ \t]+in)?|number|no\.?|#)[ \t]*:?[ \t]*|:[ \t]*|[ \t]+)|ac[ \t]*(?:(?:number|no\.?|#)[ \t]*:?[ \t]*|:[ \t]*))(?=(?:[\d*xX.\-]*\d|[\d*xX.\-]*\*{2,}))[\d*xX](?:[.\-]*[\d*xX])+/gi;
const LONG_DIGIT_REF_PATTERN = /(^|[^\d])\d{13,}(?!\d)/g;

function extractDesField(text: string): string | null {
  const value = text.match(DES_FIELD_PATTERN)?.[1]?.trim();
  return value ? value : null;
}

// Footer starts, in order of the fixtures: a Dial plus star code clause, a
// cancel tail, and a Loan plus question promo. cleanDesValue cuts the Des
// value at the first marker, so footer copy never reaches the merchant.
function cleanDesValue(raw: string): string {
  const cutAt = raw.search(/\bDial\s*\*|\bto\s+cancel\b|\bcancel\s+SMS\b|\bLoan\?/i);
  const truncated = (cutAt >= 0 ? raw.slice(0, cutAt) : raw).replace(/\s+/g, ' ').trim();
  return truncated.replace(/^For\s+/i, '');
}

function isFooterText(value: string): boolean {
  return /\bDial\s*\*|\bcancel\s+SMS\b|\bLoan\?/i.test(value);
}

function isUsableEntityName(value: string): boolean {
  const clean = value.trim();
  if (!clean || isFooterText(clean)) return false;
  if (SELF_ACCOUNT_PHRASE_PATTERN.test(clean)) return false;
  if (hasCurrencyAmount(clean)) return false;
  return /[a-zA-Z]/.test(clean);
}

function isBalanceOnlySegment(segment: string, hasExplicitAmountOrBal: boolean): boolean {
  if (/^\s*(?:Bal(?:ance)?|Av(?:ai)?l\.?\s*Bal(?:ance)?|Available\s+Bal(?:ance)?|Ledger\s+Bal(?:ance)?|Total\s+Bal(?:ance)?)\s*:?\s*(?:(?:[$€£₦]|NGN|USD|EUR|GBP|N)\s*)?[\d,.]+\s*$/i.test(segment)) {
    return true;
  }
  if (hasExplicitAmountOrBal && /^\s*Total\s*:?\s*(?:(?:[$€£₦]|NGN|USD|EUR|GBP|N)\s*)?[\d,.]+\s*$/i.test(segment)) {
    return true;
  }
  return false;
}

function stripFooterAndPromoClauses(text: string): string {
  return text
    .replace(DIAL_CLAUSE_PATTERN, ' ')
    .replace(TO_CANCEL_CLAUSE_PATTERN, ' ')
    .replace(CANCEL_CLAUSE_PATTERN, ' ')
    .replace(LOAN_CLAUSE_PATTERN, ' ')
    .replace(TRAILING_PROMO_SENTENCE_PATTERN, ' ');
}

function stripSmsFooters(text: string): string {
  const hasExplicitAmountOrBal = EXPLICIT_AMOUNT_OR_BAL_PATTERN.test(text);
  return stripFooterAndPromoClauses(text)
    .split(/[|\n]/)
    .filter(segment => !isBalanceOnlySegment(segment, hasExplicitAmountOrBal))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Des/Desc first, generic fallback second. A Des value that is only footer
// residue falls through to the generic path, which runs on footer stripped
// text, so footer only text yields no merchant instead of footer garbage.
function resolveDesMerchant(desValue: string | null, strippedText: string): string | null {
  if (desValue) {
    const cleaned = cleanDesValue(desValue);
    if (cleaned && !isFooterText(cleaned)) {
      const inner = cleaned.match(MERCHANT_PATTERN)?.[1]?.trim();
      if (inner && isUsableEntityName(inner)) return inner;
      if (isUsableEntityName(cleaned)) return cleaned;
    }
  }
  const generic = strippedText.match(MERCHANT_PATTERN)?.[1]?.trim();
  return generic && isUsableEntityName(generic) ? generic : null;
}

function extractSentYouSender(bodyText: string, combinedText: string): string | null {
  for (const candidateText of [bodyText, combinedText]) {
    const rawSender = candidateText.match(SENT_YOU_SENDER_PATTERN)?.[1]?.trim();
    if (!rawSender) continue;
    const strippedHeader = rawSender.replace(LEADING_ALERT_HEADER_PATTERN, '').trim();
    const afterColon = strippedHeader.includes(':')
      ? strippedHeader.slice(strippedHeader.lastIndexOf(':') + 1).trim()
      : strippedHeader;
    const resolved = afterColon || strippedHeader;
    if (resolved && isUsableEntityName(resolved) && !/^you$/i.test(resolved)) return resolved;
  }
  return null;
}

// Income sender, read from the Des/Desc value first. Transfer from NAME is the
// primary cue; without it the segment before the slash minus its code prefix
// is the fallback; without either the generic merchant stands in.
function extractIncomeSourceName(desValue: string | null, fallbackMerchant: string | null): string | null {
  if (desValue) {
    const fromMatch = desValue.match(/\bfrom\s+([^/;|]+?)\s*$/i)?.[1]?.trim();
    if (fromMatch && isUsableEntityName(fromMatch)) return fromMatch;
    const firstSegment = desValue.split('/')[0].trim().replace(/^[A-Z]{2,}-/, '');
    if (firstSegment && isUsableEntityName(firstSegment)) return firstSegment;
  }
  return fallbackMerchant;
}

function isGenericNotificationTitle(title: string): boolean {
  const clean = title.trim();
  if (!clean) return true;
  if (clean.length > MAX_FALLBACK_TITLE_LENGTH) return true;
  if (GENERIC_NOTIFICATION_TITLE_PATTERN.test(clean)) return true;
  return hasCurrencyAmount(clean);
}

function resolveSafeFallbackName(ctx: PreparedParseContext): string | null {
  if (ctx.hasFooterOnlyDes || ctx.direction === 'ambiguous') return null;
  if (!ctx.isRegistry && !hasStructuredBankAlertShape(ctx.combinedWithoutFooters)) return null;
  if (ctx.cleanTitle && !isGenericNotificationTitle(ctx.cleanTitle) && isUsableEntityName(ctx.cleanTitle)) {
    return ctx.cleanTitle;
  }
  return ctx.displayName;
}

function findAmountMatch(
  text: string,
  pattern: RegExp,
  rejectTrailingUnit: boolean,
): { index: number; token: string } | null {
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const token = match[1];
    if (!token) continue;
    if (rejectTrailingUnit) {
      const matchEnd = match.index + match[0].length;
      if (NON_CURRENCY_UNIT_AFTER_PATTERN.test(text.slice(matchEnd))) continue;
    }
    return { index: match.index, token };
  }
  return null;
}

function pickEarliestAmount(
  text: string,
  patterns: readonly RegExp[],
  rejectTrailingUnit: boolean,
): string | null {
  let best: { index: number; token: string } | null = null;
  for (const pattern of patterns) {
    const found = findAmountMatch(text, pattern, rejectTrailingUnit);
    if (found && (!best || found.index < best.index)) {
      best = found;
    }
  }
  return best?.token ?? null;
}

function hasCurrencyAmount(text: string): boolean {
  return (
    findAmountMatch(text, PREFIX_AMOUNT_PATTERN, true) !== null ||
    findAmountMatch(text, BARE_N_AMOUNT_PATTERN, true) !== null ||
    findAmountMatch(text, SUFFIX_AMOUNT_PATTERN, false) !== null
  );
}

function extractAmountToken(stripped: string): string | null {
  return (
    pickEarliestAmount(stripped, [EXPLICIT_AMT_FIELD_PATTERN, EXPLICIT_AMT_BARE_N_PATTERN], true) ??
    pickEarliestAmount(stripped, [PREFIX_AMOUNT_PATTERN, BARE_N_AMOUNT_PATTERN], true) ??
    findAmountMatch(stripped, SUFFIX_AMOUNT_PATTERN, false)?.token ??
    null
  );
}

const PACKAGE_TO_DISPLAY_NAME: ReadonlyMap<string, string> = new Map(
  Object.values(ALLOWED_SOURCE_METADATA).map(metadata => [metadata.packageName, metadata.displayName]),
);

// System packages outside the banking registry that still deliver bank SMS.
// com.android.mms renders Messages. Anything else unknown renders the short
// package tail, never invented branding. An empty package is not a name, so
// it reads as the same generic label the alert service already uses.
const SYSTEM_PACKAGE_DISPLAY_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'com.android.mms': 'Messages',
});

export function resolveSourceDisplayName(packageName: string): string {
  const clean = packageName.trim();
  if (!clean) return 'Payment app';
  const registry = PACKAGE_TO_DISPLAY_NAME.get(clean);
  if (registry) return registry;
  const system = SYSTEM_PACKAGE_DISPLAY_NAMES[clean];
  if (system) return system;
  return clean.split('.').filter(Boolean).pop() ?? clean;
}

function normalizeGroupedAmount(raw: string): number | null {
  const value = raw.trim();
  if (!value) return null;
  let canonical: string;
  if (value.includes('.') && value.includes(',')) canonical = value.replace(/,/g, '');
  else if (value.includes(',') && /^\d{1,3}(?:,\d{3})+$/.test(value)) canonical = value.replace(/,/g, '');
  else if (value.includes(',')) canonical = value.replace(',', '.');
  else canonical = value;
  const parsed = Number(canonical);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

interface PreparedParseContext {
  cleanTitle: string;
  bodyWithoutFooters: string;
  combinedWithoutFooters: string;
  stripped: string;
  amount: number;
  currency: string;
  displayName: string;
  desValue: string | null;
  direction: AutoCaptureDirection;
  hasFooterOnlyDes: boolean;
  isRegistry: boolean;
}

function prepareParseContext(
  notification: NativeAutoCaptureNotification,
  source: AutoCaptureSourceDescriptor,
  userCurrency?: string | null,
): PreparedParseContext | null {
  if (isExcludedAutoCapturePackage(notification.packageName) || isExcludedAutoCapturePackage(source.packageName)) {
    return null;
  }
  const rawTitle = notification.title?.trim() ?? '';
  const rawText = notification.text.trim();
  if (!rawText) return null;
  const rawCombined = rawTitle ? `${rawTitle} ${rawText}` : rawText;
  if (rawCombined.length > MAX_NOTIFICATION_TEXT) return null;

  const cleanTitle = sanitizeTextFragment(rawTitle);
  const cleanBody = sanitizeTextFragment(rawText);
  if (!cleanBody) return null;

  if (cleanTitle && isNonBankSmsSender(cleanTitle)) return null;
  if (NON_BANK_SMS_BODY_PREFIX_PATTERN.test(cleanBody)) return null;

  const combined = cleanTitle ? `${cleanTitle}\n${cleanBody}` : cleanBody;
  if (isDataUsageAlert(combined)) return null;
  if (isNonTransactionPromo(combined)) return null;
  const isRegistry = isRegistryPackage(source.packageName);
  if (!isRegistry && !passesShapedGate(combined)) return null;

  const rawDes = extractDesField(combined);
  const hasFooterOnlyDes = Boolean(rawDes && isFooterText(rawDes) && !cleanDesValue(rawDes));
  const bodyWithoutFooters = stripFooterAndPromoClauses(cleanBody);
  const combinedWithoutFooters = stripFooterAndPromoClauses(combined);
  const stripped = stripSmsFooters(combined);

  const amountToken = extractAmountToken(stripped);
  if (!amountToken) return null;
  const amount = normalizeGroupedAmount(amountToken);
  if (amount === null) return null;

  const currency =
    inferExplicitCurrency(stripped) ??
    inferExplicitCurrency(combinedWithoutFooters) ??
    resolveUserCurrency(userCurrency);

  return {
    cleanTitle,
    bodyWithoutFooters,
    combinedWithoutFooters,
    stripped,
    amount,
    currency,
    displayName: resolveSourceDisplayName(source.packageName),
    desValue: extractDesField(stripped),
    direction: detectTransferDirection(stripped),
    hasFooterOnlyDes,
    isRegistry,
  };
}

export function parseNotificationCandidate(
  notification: NativeAutoCaptureNotification,
  source: AutoCaptureSourceDescriptor,
  userCurrency?: string | null,
): CaptureCandidate | null {
  if (isExcludedAutoCapturePackage(notification.packageName) || isExcludedAutoCapturePackage(source.packageName)) {
    return null;
  }
  // Legacy expense only entry, kept for pipeline compatibility (FR-SHNEW.2):
  // shares every sanitizer, promo filter, extractor, and safe fallback rule
  // with parseAutoCaptureDetection so there is one parser implementation.
  const ctx = prepareParseContext(notification, source, userCurrency);
  if (!ctx) return null;
  const merchant =
    (ctx.direction === 'credit'
      ? extractSentYouSender(ctx.bodyWithoutFooters, ctx.combinedWithoutFooters) ??
        extractIncomeSourceName(ctx.desValue, resolveDesMerchant(ctx.desValue, ctx.stripped))
      : resolveDesMerchant(ctx.desValue, ctx.stripped)) ??
    resolveSafeFallbackName(ctx);
  if (!merchant) return null;
  return {
    merchant,
    amount: ctx.amount,
    currency: ctx.currency,
    category: 'other',
    date: notification.receivedAt,
    source: 'auto_capture',
    origin: 'auto_capture',
    note: `Detected from ${ctx.displayName}`,
  };
}

// Phase 16 D1 + Phase 19 D1 + Phase 20 D1 directed parse (brief section 4,
// FR-SHNEW.4). Debit routes to an expense candidate; credit routes to an income
// candidate with the sender as sourceName, the income category default, the
// notification time as date, and origin auto_capture for the shared saveIncome
// boundary. Ambiguous text keeps expense behavior and records the ambiguity in
// the note, never a guessed direction.
export function parseAutoCaptureDetection(
  notification: NativeAutoCaptureNotification,
  source: AutoCaptureSourceDescriptor,
  userCurrency?: string | null,
): ParsedAutoCaptureDetection | null {
  if (isExcludedAutoCapturePackage(notification.packageName) || isExcludedAutoCapturePackage(source.packageName)) {
    return null;
  }
  const ctx = prepareParseContext(notification, source, userCurrency);
  if (!ctx) return null;
  if (ctx.direction === 'credit') {
    const sourceName =
      extractSentYouSender(ctx.bodyWithoutFooters, ctx.combinedWithoutFooters) ??
      extractIncomeSourceName(ctx.desValue, resolveDesMerchant(ctx.desValue, ctx.stripped)) ??
      resolveSafeFallbackName(ctx);
    if (!sourceName) return null;
    return {
      direction: ctx.direction,
      kind: 'income',
      candidate: {
        sourceName,
        amount: ctx.amount,
        currency: ctx.currency,
        category: AUTO_CAPTURE_INCOME_CATEGORY,
        date: notification.receivedAt,
        note: `Detected from ${ctx.displayName}`,
        source: 'auto_capture',
        origin: 'auto_capture',
      },
    };
  }
  const merchant =
    resolveDesMerchant(ctx.desValue, ctx.stripped) ??
    resolveSafeFallbackName(ctx);
  if (!merchant) return null;
  return {
    direction: ctx.direction,
    kind: 'expense',
    candidate: {
      merchant,
      amount: ctx.amount,
      currency: ctx.currency,
      category: 'other',
      date: notification.receivedAt,
      source: 'auto_capture',
      origin: 'auto_capture',
      note: ctx.direction === 'ambiguous'
        ? `Detected from ${ctx.displayName} (direction unclear, kept as expense)`
        : `Detected from ${ctx.displayName}`,
    },
  };
}

function stripGroupedThreadPrefix(text: string): string {
  return text.replace(GROUPED_THREAD_PREFIX_PATTERN, '');
}

function redactSensitiveText(text: string): string {
  return text
    .replace(URL_PATTERN, ' ')
    .replace(ACCOUNT_CARD_IDENTIFIER_PATTERN, ' ')
    .replace(LONG_DIGIT_REF_PATTERN, '$1 ');
}

function normalizeMultilineText(text: string): string {
  return text
    .split(/\r?\n/)
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

function sanitizeTextFragment(raw: string): string {
  if (!raw.trim()) return '';
  const withoutThreadPrefix = stripGroupedThreadPrefix(raw.trim());
  const redacted = redactSensitiveText(withoutThreadPrefix);
  return normalizeMultilineText(redacted);
}

// Phase 19 D1 redacting sanitizer (native parity rule with Kotlin):
// Rejects only when id, packageName, or text is missing, when receivedAt is
// invalid, when combined length exceeds 1200 chars, or when redaction leaves
// empty text. Leading grouped-thread prefixes (such as "12 messages | ") are
// stripped, and URLs, masked/unmasked account or card references, and 13+
// digit reference/session IDs are redacted in memory rather than dropping the
// entire bank alert. Raw notification text is never logged or persisted.
export function sanitizeNativeNotification(notification: NativeAutoCaptureNotification): NativeAutoCaptureNotification | null {
  if (!notification.id || !notification.packageName || !notification.text.trim()) return null;
  if (!(notification.receivedAt > 0 && Number.isFinite(notification.receivedAt))) return null;
  const rawTitle = notification.title?.trim() ?? '';
  const rawText = notification.text.trim();
  const rawCombined = rawTitle ? `${rawTitle} ${rawText}` : rawText;
  if (rawCombined.length > MAX_NOTIFICATION_TEXT) return null;

  const cleanText = sanitizeTextFragment(rawText);
  if (!cleanText) return null;
  const cleanTitle = sanitizeTextFragment(rawTitle);

  return {
    id: notification.id.slice(0, 100),
    packageName: notification.packageName,
    text: cleanText,
    title: cleanTitle || undefined,
    receivedAt: notification.receivedAt,
  };
}

const EUR_CURRENCY_PATTERN = /€|(?<![A-Za-z])EUR(?![A-Za-z])/i;
const GBP_CURRENCY_PATTERN = /£|(?<![A-Za-z])GBP(?![A-Za-z])/i;
const NGN_CURRENCY_PATTERN = /₦|(?<![A-Za-z])NGN(?![A-Za-z])/i;
const USD_CURRENCY_PATTERN = /\$|(?<![A-Za-z])USD(?![A-Za-z])/i;

function inferExplicitCurrency(text: string): string | null {
  if (EUR_CURRENCY_PATTERN.test(text)) return 'EUR';
  if (GBP_CURRENCY_PATTERN.test(text)) return 'GBP';
  if (NGN_CURRENCY_PATTERN.test(text) || findAmountMatch(text, BARE_N_AMOUNT_PATTERN, true) !== null) return 'NGN';
  if (USD_CURRENCY_PATTERN.test(text)) return 'USD';
  return null;
}

export function getUnavailableReason(): string { return UNAVAILABLE_REASON; }

// Phase 14 M1 autostart guide. Android exposes no API that reports whether an
// OEM autostart manager allows this app, so every row is static instructions
// written from public settings paths, never a sensed state. The guide always
// opens with the generic row; brand rows narrow the path where the location
// differs. No row claims the app verified anything on device.
export const AUTOSTART_GUIDE: readonly AutostartGuideEntry[] = Object.freeze([
  {
    brand: 'Generic Android',
    systemPath: 'Settings > Apps > PeachSpend > Battery',
    steps: [
      'Open Settings, then Apps, then PeachSpend.',
      'Open Battery and choose Unrestricted.',
      'If the phone maker list below matches this device, follow that row too.',
    ],
  },
  {
    brand: 'Samsung',
    systemPath: 'Settings > Battery > Background usage limits',
    steps: [
      'Open Settings, then Battery, then Background usage limits.',
      'Make sure PeachSpend is not in Sleeping apps or Deep sleeping apps.',
      'Open Settings, then Apps, then PeachSpend, then Battery, and choose Unrestricted.',
    ],
  },
  {
    brand: 'Xiaomi',
    systemPath: 'Settings > Apps > Manage apps > PeachSpend',
    steps: [
      'Open Settings, then Apps, then Manage apps, then PeachSpend.',
      'Turn on Autostart.',
      'Open Battery saver and choose No restrictions.',
    ],
  },
  {
    brand: 'Huawei',
    systemPath: 'Settings > Battery > App launch',
    steps: [
      'Open Settings, then Battery, then App launch.',
      'Turn off Manage automatically for PeachSpend.',
      'Turn on Auto-launch, Secondary launch, and Run in background, then confirm.',
    ],
  },
  {
    brand: 'Oppo and Realme',
    systemPath: 'Settings > Apps > PeachSpend > Battery usage',
    steps: [
      'Open Settings, then Apps, then PeachSpend.',
      'Open Battery usage and choose Allow background activity.',
      'Open Settings, then Battery, then App auto-launch, and allow PeachSpend.',
    ],
  },
  {
    brand: 'Vivo',
    systemPath: 'Settings > Battery > Background power consumption management',
    steps: [
      'Open Settings, then Battery, then Background power consumption management.',
      'Allow PeachSpend to run in the background.',
      'Open Settings, then Apps, then PeachSpend, then Battery, and choose Unrestricted.',
    ],
  },
  {
    brand: 'OnePlus',
    systemPath: 'Settings > Apps > PeachSpend > Battery',
    steps: [
      'Open Settings, then Apps, then PeachSpend, then Battery.',
      'Choose Unrestricted or Allow background activity.',
      'Open Recent apps, pull down on PeachSpend, and lock it if the lock option appears.',
    ],
  },
]);

export function getAutostartGuide(): readonly AutostartGuideEntry[] { return AUTOSTART_GUIDE; }
