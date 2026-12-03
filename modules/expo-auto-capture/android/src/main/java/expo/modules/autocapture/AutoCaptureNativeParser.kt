package expo.modules.autocapture

import java.text.DecimalFormat
import java.text.DecimalFormatSymbols
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID

// Native transaction sanitizer and parser mirroring app/data/AutoCaptureSource.ts
// (Phase 16 D1 + Phase 19 D1 + Phase 20 D1) so notifications captured inside
// :autocapture redact sensitive tokens in memory, reject excluded packages,
// telecom/data-usage alerts, and non-transaction promos, and parse Nigerian
// bank SMS and OPay alerts deterministically without ever storing or logging
// raw notification text.
object AutoCaptureNativeParser {
  const val MAX_NOTIFICATION_TEXT = 1200
  private const val MAX_FALLBACK_TITLE_LENGTH = 60
  private const val DEFAULT_CURRENCY = "NGN"

  data class SanitizedNotification(val title: String?, val text: String)

  data class ParsedDetection(
    val draftId: String,
    val sourceId: String,
    val packageName: String,
    val appName: String,
    val receivedAt: Long,
    val amount: Double,
    val currency: String,
    val kind: String,
    val merchant: String,
    val sourceName: String?,
    val confidence: Double?,
    val directionAmbiguous: Boolean,
    val note: String,
    val amountText: String,
    val timeText: String,
  )

  private enum class Direction {
    DEBIT,
    CREDIT,
    AMBIGUOUS,
  }

  private data class AmountMatch(val index: Int, val token: String)

  private val NON_BANK_SMS_SENDER_PATTERN = Regex(
    """^(?:mtnn?|mtn[\s_-]+(?:ng|nigeria)|airtel(?:[\s_-]*(?:eodn|cyber|ng|nigeria|promo|bonus))?|glo(?:[\s_-]*(?:ng|world|promo))?|9mobile|opay[\s_-]*bonus)$""",
    RegexOption.IGNORE_CASE,
  )

  private val NON_BANK_SMS_BODY_PREFIX_PATTERN = Regex(
    """^(?:mtnn|airtel[\s_-]*(?:eodn|cyber)|opay[\s_-]*bonus)\s*:""",
    RegexOption.IGNORE_CASE,
  )

  private val DATA_USAGE_ALERT_PATTERN = Regex(
    """\b(?:data\s+usage|data\s+balance\b|remaining\s+data(?:\s+balance)?|(?:\d+(?:\.\d+)?\s*)?(?:kb|mb|gb|tb)(?:/(?:kb|mb|gb|tb))?\s+(?:data\s+)?(?:used|usage|remaining|left|consumed|exhausted|balance)\b|(?:used|consumed|exhausted|spent)\s+\d+(?:\.\d+)?\s*(?:kb|mb|gb|tb)\b)""",
    RegexOption.IGNORE_CASE,
  )

  private val STRUCTURED_BANK_ALERT_PATTERN = Regex(
    """\b(?:amt|amount|des|desc(?:ription)?|narration|remarks?|bal(?:ance)?|av(?:ai)?l\.?\s*bal(?:ance)?|available\s+bal(?:ance)?)\s*:|\btxn\s*:\s*(?:dr|cr)\b|\b(?:debit|credit)\s+alert\b|\bincoming\s+transfer\b|\b(?:transfer|payment)\s+successful\b|\bwithdrawal\b|\binterest\s+earned\b""",
    RegexOption.IGNORE_CASE,
  )

  private val SHAPED_KEYWORD_PATTERN = Regex(
    """\b(debit|credit|spend|spent|pay|receiv|sent|transfer|withdraw|deposit|transact|balance|interest\s+earned)\w*""",
    RegexOption.IGNORE_CASE,
  )

  private val PROMO_SIGNAL_PATTERN = Regex(
    """\b(?:loan\s+limit|credit\s+limit|borrow\s+up\s+to|instant\s+loan|loan\s+offer|pre-?approved\s+loan|eligible\s+for|cashback|black\s+friday|flash\s+(?:sale|promo|deal)|limited[\s-]+time\s+(?:offer|deal|promo)|special\s+(?:offer|deal|promo)|promo(?:tion)?|invite\s+(?:your\s+)?friends?|refer\s+(?:a\s+)?friend|referral\s+bonus|daily\s+quota|bonus\s+quota|quota\s+(?:remaining|left|alert)|target\s+savings|activate\s+sms\s+alerts?|subscribe\s+(?:for|to)\s+sms\s+alerts?|enable\s+sms\s+(?:alerts?|notifications?)|turn\s+on\s+sms\s+alerts?|sms\s+alert\s+service|opt[\s-]+in\s+(?:for|to)\s+sms|opt[\s-]+out|win\s+up\s+to|get\s+up\s+to|enjoy\s+up\s+to|earn\s+up\s+to|apply\s+now|claim\s+(?:your\s+)?(?:bonus|reward|quota|offer)|off\s+your\s+next|bonus\s+on\s+your\s+next|discount\s+of)\b""",
    RegexOption.IGNORE_CASE,
  )

  private val EXECUTED_TRANSACTION_PATTERN = Regex(
    """\btxn\s*:\s*(?:dr|cr)\b|\b(?:amt|amount)\s*:|\b(?:debit|credit)\s+alert\b|\b(?:debited|credited)\b|\bincoming\s+transfer\b|\b(?:transfer|payment|withdrawal|purchase)\s+successful\b|\binterest\s+earned\b|\b(?:has\s+)?sent\s+you\b|\byou\s+(?:sent|paid|spent|received|withdrew|made\s+a\b)|\b(?:paid|spent|sent|received|withdrawn|withdrawal|charged)\b|(?:^|\n)\s*(?:debit|credit)(?!\s+(?:limit|score|card|offer|facility|promo|line))\b""",
    RegexOption.IGNORE_CASE,
  )

  private const val AMOUNT_CORE =
    """\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?|\d+,\d{1,2}"""
  private const val CURRENCY_PREFIX =
    """(?:[$€£₦]|(?<![A-Za-z])(?:USD|EUR|GBP|NGN)(?![A-Za-z]))"""
  private const val CURRENCY_SUFFIX =
    """(?:[$€£₦]|(?<![A-Za-z])(?:USD|EUR|GBP|NGN)(?![A-Za-z]))"""
  private const val BARE_N_PREFIX = """(?<![A-Za-z])N(?=\s*\d)"""
  private const val AMOUNT_END_GUARD = """(?!\d|[.,]\d)"""

  private val PREFIX_AMOUNT_PATTERN = Regex(
    """$CURRENCY_PREFIX\s*($AMOUNT_CORE)$AMOUNT_END_GUARD""",
    RegexOption.IGNORE_CASE,
  )
  private val BARE_N_AMOUNT_PATTERN = Regex(
    """$BARE_N_PREFIX\s*($AMOUNT_CORE)$AMOUNT_END_GUARD""",
  )
  private val SUFFIX_AMOUNT_PATTERN = Regex(
    """(?<!\d)(?<!\d[.,])($AMOUNT_CORE)$AMOUNT_END_GUARD\s*$CURRENCY_SUFFIX""",
    RegexOption.IGNORE_CASE,
  )
  private val EXPLICIT_AMT_FIELD_PATTERN = Regex(
    """\b(?:amt|amount)\s*:\s*(?:$CURRENCY_PREFIX\s*)?($AMOUNT_CORE)$AMOUNT_END_GUARD""",
    RegexOption.IGNORE_CASE,
  )
  private val EXPLICIT_AMT_BARE_N_PATTERN = Regex(
    """\b(?:[Aa][Mm][Tt]|[Aa][Mm][Oo][Uu][Nn][Tt])\s*:\s*$BARE_N_PREFIX\s*($AMOUNT_CORE)$AMOUNT_END_GUARD""",
  )
  private val NON_CURRENCY_UNIT_AFTER_PATTERN = Regex(
    """^(?:\s*(?:(?:MB|GB|KB|TB|mins?|hrs?|hours?|days?|weeks?|months?|years?|km|kg)(?![A-Za-z])|%)|(?:st|nd|rd|th)(?![A-Za-z]))""",
    RegexOption.IGNORE_CASE,
  )
  private val MERCHANT_PATTERN = Regex(
    """\b(?:at|to|from)\b\s+([^.;|]+?)(?:\s+(?:on|with|using)\b|[.;|]|$)""",
    RegexOption.IGNORE_CASE,
  )

  private val INCOMING_CREDIT_PATTERN = Regex(
    """\bincoming\s+transfer\b|\b(?:has\s+)?sent\s+you\b|\breceived\s+from\b|\bcredit\s+alert\b|\binterest\s+earned\b""",
    RegexOption.IGNORE_CASE,
  )
  private val EXPLICIT_DEBIT_PATTERN = Regex(
    """\btxn\s*:\s*dr\b|\bdebit(?:ed)?\b(?!\s+card\s+(?:offer|promo|deal|application))|\bpaid\b|\bspent\b|\bwithdraw(?:n|al)?\b""",
    RegexOption.IGNORE_CASE,
  )
  private val DEBIT_SIGNAL_PATTERN = Regex(
    """\btxn\s*:\s*dr\b|\bdebit(?:ed)?\b(?!\s+card\s+(?:offer|promo|deal|application))|\bsent\b(?!\s+you\b)|\bpaid\b|\bspent\b|\bwithdraw(?:n|al)?\b""",
    RegexOption.IGNORE_CASE,
  )
  private val CREDIT_SIGNAL_PATTERN = Regex(
    """\btxn\s*:\s*cr\b|\bcredit(?:\s+alert|ed)?\b(?!\s+(?:limit|score|card|offer|facility|line))|\bincoming\s+transfer\b|\b(?:has\s+)?sent\s+you\b|\breceived(?:\s+from)?\b|\binterest\s+earned\b""",
    RegexOption.IGNORE_CASE,
  )

  private val DES_FIELD_PATTERN = Regex(
    """\b(?:desc(?:ription)?|des|narration|remarks?)\s*:\s*([\s\S]*?)(?=\b(?:acc(?:ount)?|acct|amt|amount|avail\.?\s*bal(?:ance)?|avl\.?\s*bal(?:ance)?|available\s+bal(?:ance)?|ledger\s+bal(?:ance)?|bal(?:ance)?|total(?:\s+bal(?:ance)?)?|date|txn|time|ref(?:erence)?|narration|remarks?|desc(?:ription)?|des|ac)\s*:|$)""",
    RegexOption.IGNORE_CASE,
  )
  private val EXPLICIT_AMOUNT_OR_BAL_PATTERN = Regex(
    """\b(?:amt|amount|bal(?:ance)?|av(?:ai)?l\.?\s*bal(?:ance)?|available\s+bal(?:ance)?|ledger\s+bal(?:ance)?)\s*:""",
    RegexOption.IGNORE_CASE,
  )

  private val FOOTER_CUT_PATTERN = Regex(
    """\bDial\s*\*|\bto\s+cancel\b|\bcancel\s+SMS\b|\bLoan\?""",
    RegexOption.IGNORE_CASE,
  )
  private val FOOTER_TEST_PATTERN = Regex(
    """\bDial\s*\*|\bcancel\s+SMS\b|\bLoan\?""",
    RegexOption.IGNORE_CASE,
  )
  private val BALANCE_ONLY_PRIMARY_PATTERN = Regex(
    """^\s*(?:Bal(?:ance)?|Av(?:ai)?l\.?\s*Bal(?:ance)?|Available\s+Bal(?:ance)?|Ledger\s+Bal(?:ance)?|Total\s+Bal(?:ance)?)\s*:?\s*(?:(?:[$€£₦]|NGN|USD|EUR|GBP|N)\s*)?[\d,.]+\s*$""",
    RegexOption.IGNORE_CASE,
  )
  private val TOTAL_ONLY_SEGMENT_PATTERN = Regex(
    """^\s*Total\s*:?\s*(?:(?:[$€£₦]|NGN|USD|EUR|GBP|N)\s*)?[\d,.]+\s*$""",
    RegexOption.IGNORE_CASE,
  )

  private val DIAL_CLAUSE_PATTERN = Regex("""\bDial\s*\*[\d*]*(?:\*[\d*]+)*#?[^\n;|]*""", RegexOption.IGNORE_CASE)
  private val TO_CANCEL_CLAUSE_PATTERN = Regex("""\bto\s+cancel\s+SMS\s+Alerts?[^\n;|]*""", RegexOption.IGNORE_CASE)
  private val CANCEL_CLAUSE_PATTERN = Regex("""\bcancel\s+SMS\s+Alerts?[^\n;|]*""", RegexOption.IGNORE_CASE)
  private val LOAN_CLAUSE_PATTERN = Regex("""\bLoan\?[^\n;|]*""", RegexOption.IGNORE_CASE)
  private val TRAILING_PROMO_SENTENCE_PATTERN = Regex(
    """\b(?:(?:get|enjoy|earn|win|claim|grab|unlock)\s+(?:up\s+to\b|instant\b|free\b|extra\b|more\b|\d+%|(?:a|your)\s+(?:bonus|reward|cashback|discount|quota)\b|(?:[$€£₦]|NGN|USD|EUR|GBP)\s*\d)|(?:invite|refer)\s+(?:your\s+)?(?:friends?|a\s+friend)\b|(?:tap|click)\s+(?:here\s+)?to\s+(?:claim|get|enjoy|win|earn|activate|apply|view|subscribe)\b|for\s+(?:enquiries|inquiries|help|support|complaints)\b|thank\s+you\s+for\s+(?:banking|choosing|using)\b)[^.\n|!]*[.!]?""",
    RegexOption.IGNORE_CASE,
  )

  private val SENT_YOU_SENDER_PATTERN = Regex(
    """(?:^|[.\n|])\s*([^.\n|]{1,80}?)\s+(?:has\s+)?sent\s+you\b""",
    RegexOption.IGNORE_CASE,
  )
  private val LEADING_ALERT_HEADER_PATTERN = Regex(
    """^(?:incoming\s+transfer(?:\s+successful)?|credit\s+alert|debit\s+alert|transfer\s+alert|transaction\s+alert|payment\s+received)\s*[:\-|]?\s*""",
    RegexOption.IGNORE_CASE,
  )
  private val SELF_ACCOUNT_PHRASE_PATTERN = Regex(
    """^(?:your|my)\s+(?:[\w-]+\s+)?(?:account|acct|card|wallet|balance|savings|bank)\b""",
    RegexOption.IGNORE_CASE,
  )
  private val GENERIC_NOTIFICATION_TITLE_PATTERN = Regex(
    """^(?:(?:debit|credit|transaction|transfer|incoming\s+transfer|outgoing\s+transfer|payment|withdrawal|account|bank|balance|sms)\s*(?:alert|notification|successful|received|sent|message|update)?|alert|notification|new\s+messages?|messages?)[!.:]*$""",
    RegexOption.IGNORE_CASE,
  )

  private val GROUPED_THREAD_PREFIX_PATTERN = Regex(
    """^\s*\d+\s+(?:(?:new|unread)\s+)?messages?\s*(?:\||:|\u2022|-)\s*""",
    RegexOption.IGNORE_CASE,
  )
  private val URL_PATTERN = Regex("""(?:https?://|www\.)\S+""", RegexOption.IGNORE_CASE)
  private val ACCOUNT_CARD_IDENTIFIER_PATTERN = Regex(
    """\b(?:(?:card|account|acct|acc)[ \t]*(?:(?:ending(?:[ \t]+in)?|number|no\.?|#)[ \t]*:?[ \t]*|:[ \t]*|[ \t]+)|ac[ \t]*(?:(?:number|no\.?|#)[ \t]*:?[ \t]*|:[ \t]*))(?=(?:[\d*xX.\-]*\d|[\d*xX.\-]*\*{2,}))[\d*xX](?:[.\-]*[\d*xX])+""",
    RegexOption.IGNORE_CASE,
  )
  private val LONG_DIGIT_REF_PATTERN = Regex("""(^|[^\d])\d{13,}(?!\d)""")

  private val INCOME_FROM_PATTERN = Regex("""\bfrom\s+([^/;|]+?)\s*$""", RegexOption.IGNORE_CASE)
  private val CODE_PREFIX_PATTERN = Regex("""^[A-Z]{2,}-""")
  private val WHITESPACE_PATTERN = Regex("""\s+""")
  private val HORIZONTAL_WHITESPACE_PATTERN = Regex("""[ \t]+""")
  private val LINE_SPLIT_PATTERN = Regex("""\r?\n""")
  private val ASCII_LETTER_PATTERN = Regex("""[a-zA-Z]""")
  private val GROUPED_THOUSANDS_PATTERN = Regex("""^\d{1,3}(?:,\d{3})+$""")
  private val FOR_PREFIX_PATTERN = Regex("""^For\s+""", RegexOption.IGNORE_CASE)

  private val EUR_PATTERN = Regex("""€|(?<![A-Za-z])EUR(?![A-Za-z])""", RegexOption.IGNORE_CASE)
  private val GBP_PATTERN = Regex("""£|(?<![A-Za-z])GBP(?![A-Za-z])""", RegexOption.IGNORE_CASE)
  private val NGN_PATTERN = Regex("""₦|(?<![A-Za-z])NGN(?![A-Za-z])""", RegexOption.IGNORE_CASE)
  private val USD_PATTERN = Regex("""\$|(?<![A-Za-z])USD(?![A-Za-z])""", RegexOption.IGNORE_CASE)

  // Phase 19 redacting sanitizer matching sanitizeNativeNotification in
  // app/data/AutoCaptureSource.ts. Enforces the 1200-char boundary, strips
  // leading grouped-thread prefixes (such as "12 messages | "), and redacts
  // URLs, account/card identifiers, and 13+ digit references in memory while
  // preserving currency amounts, line breaks, and structured SMS labels.
  fun sanitize(title: String?, text: String?): SanitizedNotification? {
    val rawTitle = title?.trim().orEmpty()
    val rawText = text?.trim().orEmpty()
    if (rawText.isEmpty()) return null
    val rawCombined = if (rawTitle.isNotEmpty()) "$rawTitle $rawText" else rawText
    if (rawCombined.length > MAX_NOTIFICATION_TEXT) return null

    val cleanText = sanitizeTextFragment(rawText)
    if (cleanText.isEmpty()) return null
    val cleanTitle = sanitizeTextFragment(rawTitle).takeIf { it.isNotEmpty() }
    return SanitizedNotification(cleanTitle, cleanText)
  }

  fun isNonTransactionPromo(text: String): Boolean {
    return PROMO_SIGNAL_PATTERN.containsMatchIn(text) && !EXECUTED_TRANSACTION_PATTERN.containsMatchIn(text)
  }

  fun parse(payload: Map<String, Any?>, nowMs: Long = System.currentTimeMillis()): ParsedDetection? {
    val notificationId = (payload["id"] as? String)?.trim().orEmpty()
    val packageName = (payload["packageName"] as? String)?.trim().orEmpty()
    val rawText = (payload["text"] as? String)?.trim().orEmpty()
    val rawTitle = (payload["title"] as? String)?.trim().orEmpty()
    val receivedAt = (payload["receivedAt"] as? Number)?.toLong() ?: 0L
    if (packageName.isEmpty() || AutoCaptureModule.isExcludedPackage(packageName) || rawText.isEmpty() || receivedAt <= 0L) {
      return null
    }

    val sanitized = sanitize(rawTitle, rawText) ?: return null
    val cleanTitle = sanitized.title.orEmpty()
    val cleanBody = sanitized.text

    if (cleanTitle.isNotEmpty() && isNonBankSmsSender(cleanTitle)) return null
    if (NON_BANK_SMS_BODY_PREFIX_PATTERN.containsMatchIn(cleanBody)) return null

    val combined = if (cleanTitle.isNotEmpty()) "$cleanTitle\n$cleanBody" else cleanBody
    if (isDataUsageAlert(combined)) return null
    if (isNonTransactionPromo(combined)) return null
    val isRegistry = AutoCaptureModule.isSupportedPackage(packageName)
    if (!isRegistry && !SHAPED_KEYWORD_PATTERN.containsMatchIn(combined)) {
      return null
    }

    val rawDes = extractDesField(combined)
    val hasFooterOnlyDes = rawDes != null && isFooterText(rawDes) && cleanDesValue(rawDes).isEmpty()
    val bodyWithoutFooters = stripFooterAndPromoClauses(cleanBody)
    val combinedWithoutFooters = stripFooterAndPromoClauses(combined)
    val stripped = stripSmsFooters(combined)

    val amountToken = extractAmountToken(stripped) ?: return null
    val amount = normalizeGroupedAmount(amountToken) ?: return null
    val currency = inferExplicitCurrency(stripped)
      ?: inferExplicitCurrency(combinedWithoutFooters)
      ?: DEFAULT_CURRENCY
    val displayName = resolveSourceDisplayName(packageName)
    val sourceId = AutoCaptureModule.sourceId(packageName)
    val desValue = extractDesField(stripped)
    val direction = detectTransferDirection(stripped)

    val kind: String
    val merchant: String
    val sourceName: String?
    val directionAmbiguous: Boolean
    val note: String

    if (direction == Direction.CREDIT) {
      val resolvedSender = extractSentYouSender(bodyWithoutFooters, combinedWithoutFooters)
        ?: extractIncomeSourceName(desValue, resolveDesMerchant(desValue, stripped))
        ?: resolveSafeFallbackName(
          cleanTitle = cleanTitle,
          displayName = displayName,
          direction = direction,
          hasFooterOnlyDes = hasFooterOnlyDes,
          isRegistry = isRegistry,
          combinedWithoutFooters = combinedWithoutFooters,
        )
        ?: return null
      kind = "income"
      merchant = resolvedSender
      sourceName = resolvedSender
      directionAmbiguous = false
      note = "Detected from $displayName"
    } else {
      val resolvedMerchant = resolveDesMerchant(desValue, stripped)
        ?: resolveSafeFallbackName(
          cleanTitle = cleanTitle,
          displayName = displayName,
          direction = direction,
          hasFooterOnlyDes = hasFooterOnlyDes,
          isRegistry = isRegistry,
          combinedWithoutFooters = combinedWithoutFooters,
        )
        ?: return null
      kind = "expense"
      merchant = resolvedMerchant
      sourceName = null
      directionAmbiguous = (direction == Direction.AMBIGUOUS)
      note = if (directionAmbiguous) {
        "Detected from $displayName (direction unclear, kept as expense)"
      } else {
        "Detected from $displayName"
      }
    }

    val draftId = buildDeterministicDraftId(notificationId, packageName, receivedAt, kind, merchant, amount)
    return ParsedDetection(
      draftId = draftId,
      sourceId = sourceId,
      packageName = packageName,
      appName = displayName,
      receivedAt = receivedAt,
      amount = amount,
      currency = currency,
      kind = kind,
      merchant = merchant,
      sourceName = sourceName,
      confidence = null,
      directionAmbiguous = directionAmbiguous,
      note = note,
      amountText = formatCurrency(amount, currency),
      timeText = formatRelativeTime(receivedAt, nowMs),
    )
  }

  fun resolveSourceDisplayName(packageName: String): String {
    val clean = packageName.trim()
    if (clean.isEmpty()) return "Payment app"
    AutoCaptureModule.registryDisplayName(clean)?.let { return it }
    if (clean == "com.android.mms") return "Messages"
    return clean.split('.').lastOrNull { it.isNotEmpty() } ?: clean
  }

  private fun stripGroupedThreadPrefix(text: String): String {
    return text.replace(GROUPED_THREAD_PREFIX_PATTERN, "")
  }

  private fun redactSensitiveText(text: String): String {
    val withoutUrls = text.replace(URL_PATTERN, " ")
    val withoutAccounts = withoutUrls.replace(ACCOUNT_CARD_IDENTIFIER_PATTERN, " ")
    return LONG_DIGIT_REF_PATTERN.replace(withoutAccounts) { "${it.groupValues[1]} " }
  }

  private fun normalizeMultilineText(text: String): String {
    return text
      .split(LINE_SPLIT_PATTERN)
      .map { it.replace(HORIZONTAL_WHITESPACE_PATTERN, " ").trim() }
      .filter { it.isNotEmpty() }
      .joinToString("\n")
  }

  private fun sanitizeTextFragment(raw: String): String {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return ""
    val withoutPrefix = stripGroupedThreadPrefix(trimmed)
    val redacted = redactSensitiveText(withoutPrefix)
    return normalizeMultilineText(redacted)
  }

  private fun buildDeterministicDraftId(
    notificationId: String,
    packageName: String,
    receivedAt: Long,
    kind: String,
    merchant: String,
    amount: Double,
  ): String {
    val seed = notificationId.ifEmpty { "$packageName|$receivedAt|$kind|$merchant|$amount" }
    val uuid = UUID.nameUUIDFromBytes(seed.toByteArray(Charsets.UTF_8)).toString()
    return "native-$uuid"
  }

  private fun detectTransferDirection(text: String): Direction {
    val hasIncomingCredit = INCOMING_CREDIT_PATTERN.containsMatchIn(text)
    val hasExplicitDebit = EXPLICIT_DEBIT_PATTERN.containsMatchIn(text)
    if (hasIncomingCredit && !hasExplicitDebit) return Direction.CREDIT
    val debit = DEBIT_SIGNAL_PATTERN.containsMatchIn(text)
    val credit = CREDIT_SIGNAL_PATTERN.containsMatchIn(text)
    return when {
      debit && !credit -> Direction.DEBIT
      credit && !debit -> Direction.CREDIT
      else -> Direction.AMBIGUOUS
    }
  }

  private fun extractDesField(text: String): String? {
    val value = DES_FIELD_PATTERN.find(text)?.groupValues?.getOrNull(1)?.trim()
    return value?.takeIf { it.isNotEmpty() }
  }

  private fun cleanDesValue(raw: String): String {
    val match = FOOTER_CUT_PATTERN.find(raw)
    val sliced = if (match != null) raw.substring(0, match.range.first) else raw
    val normalized = sliced.replace(WHITESPACE_PATTERN, " ").trim()
    return normalized.replace(FOR_PREFIX_PATTERN, "")
  }

  private fun isFooterText(value: String): Boolean = FOOTER_TEST_PATTERN.containsMatchIn(value)

  private fun isNonBankSmsSender(title: String): Boolean {
    return NON_BANK_SMS_SENDER_PATTERN.matches(title.trim())
  }

  private fun isDataUsageAlert(text: String): Boolean {
    return DATA_USAGE_ALERT_PATTERN.containsMatchIn(text)
  }

  private fun hasStructuredBankAlertShape(text: String): Boolean {
    return STRUCTURED_BANK_ALERT_PATTERN.containsMatchIn(text)
  }

  private fun isUsableEntityName(value: String): Boolean {
    val clean = value.trim()
    if (clean.isEmpty() || isFooterText(clean)) return false
    if (SELF_ACCOUNT_PHRASE_PATTERN.containsMatchIn(clean)) return false
    if (hasCurrencyAmount(clean)) return false
    return ASCII_LETTER_PATTERN.containsMatchIn(clean)
  }

  private fun isBalanceOnlySegment(segment: String, hasExplicitAmountOrBal: Boolean): Boolean {
    if (BALANCE_ONLY_PRIMARY_PATTERN.matches(segment)) return true
    if (hasExplicitAmountOrBal && TOTAL_ONLY_SEGMENT_PATTERN.matches(segment)) return true
    return false
  }

  private fun stripFooterAndPromoClauses(text: String): String {
    return text
      .replace(DIAL_CLAUSE_PATTERN, " ")
      .replace(TO_CANCEL_CLAUSE_PATTERN, " ")
      .replace(CANCEL_CLAUSE_PATTERN, " ")
      .replace(LOAN_CLAUSE_PATTERN, " ")
      .replace(TRAILING_PROMO_SENTENCE_PATTERN, " ")
  }

  private fun stripSmsFooters(text: String): String {
    val hasExplicitAmountOrBal = EXPLICIT_AMOUNT_OR_BAL_PATTERN.containsMatchIn(text)
    return stripFooterAndPromoClauses(text)
      .split('|', '\n')
      .filter { !isBalanceOnlySegment(it, hasExplicitAmountOrBal) }
      .joinToString(" ")
      .replace(WHITESPACE_PATTERN, " ")
      .trim()
  }

  private fun findAmountMatch(
    text: String,
    pattern: Regex,
    rejectTrailingUnit: Boolean,
  ): AmountMatch? {
    for (match in pattern.findAll(text)) {
      val token = match.groupValues.getOrNull(1)
      if (token.isNullOrEmpty()) continue
      if (rejectTrailingUnit) {
        val matchEnd = match.range.last + 1
        if (NON_CURRENCY_UNIT_AFTER_PATTERN.containsMatchIn(text.substring(matchEnd))) continue
      }
      return AmountMatch(match.range.first, token)
    }
    return null
  }

  private fun pickEarliestAmount(
    text: String,
    patterns: List<Regex>,
    rejectTrailingUnit: Boolean,
  ): String? {
    var best: AmountMatch? = null
    for (pattern in patterns) {
      val found = findAmountMatch(text, pattern, rejectTrailingUnit)
      if (found != null && (best == null || found.index < best.index)) {
        best = found
      }
    }
    return best?.token
  }

  fun hasCurrencyAmount(text: String): Boolean {
    return findAmountMatch(text, PREFIX_AMOUNT_PATTERN, true) != null ||
      findAmountMatch(text, BARE_N_AMOUNT_PATTERN, true) != null ||
      findAmountMatch(text, SUFFIX_AMOUNT_PATTERN, false) != null
  }

  private fun extractAmountToken(stripped: String): String? {
    return pickEarliestAmount(stripped, listOf(EXPLICIT_AMT_FIELD_PATTERN, EXPLICIT_AMT_BARE_N_PATTERN), true)
      ?: pickEarliestAmount(stripped, listOf(PREFIX_AMOUNT_PATTERN, BARE_N_AMOUNT_PATTERN), true)
      ?: findAmountMatch(stripped, SUFFIX_AMOUNT_PATTERN, false)?.token
  }

  private fun resolveDesMerchant(desValue: String?, strippedText: String): String? {
    if (desValue != null) {
      val cleaned = cleanDesValue(desValue)
      if (cleaned.isNotEmpty() && !isFooterText(cleaned)) {
        val inner = MERCHANT_PATTERN.find(cleaned)?.groupValues?.getOrNull(1)?.trim()
        if (!inner.isNullOrEmpty() && isUsableEntityName(inner)) return inner
        if (isUsableEntityName(cleaned)) return cleaned
      }
    }
    val generic = MERCHANT_PATTERN.find(strippedText)?.groupValues?.getOrNull(1)?.trim()
    return generic?.takeIf { isUsableEntityName(it) }
  }

  private fun extractSentYouSender(bodyText: String, combinedText: String): String? {
    for (candidateText in listOf(bodyText, combinedText)) {
      val rawSender = SENT_YOU_SENDER_PATTERN.find(candidateText)?.groupValues?.getOrNull(1)?.trim()
      if (rawSender.isNullOrEmpty()) continue
      val strippedHeader = rawSender.replace(LEADING_ALERT_HEADER_PATTERN, "").trim()
      val afterColon = if (strippedHeader.contains(':')) {
        strippedHeader.substring(strippedHeader.lastIndexOf(':') + 1).trim()
      } else {
        strippedHeader
      }
      val resolved = afterColon.ifEmpty { strippedHeader }
      if (resolved.isNotEmpty() && isUsableEntityName(resolved) && !resolved.equals("you", ignoreCase = true)) {
        return resolved
      }
    }
    return null
  }

  private fun extractIncomeSourceName(desValue: String?, fallbackMerchant: String?): String? {
    if (desValue != null) {
      val fromMatch = INCOME_FROM_PATTERN.find(desValue)?.groupValues?.getOrNull(1)?.trim()
      if (!fromMatch.isNullOrEmpty() && isUsableEntityName(fromMatch)) return fromMatch
      val firstSegment = desValue.split('/')[0].trim().replace(CODE_PREFIX_PATTERN, "")
      if (firstSegment.isNotEmpty() && isUsableEntityName(firstSegment)) return firstSegment
    }
    return fallbackMerchant
  }

  private fun isGenericNotificationTitle(title: String): Boolean {
    val clean = title.trim()
    if (clean.isEmpty()) return true
    if (clean.length > MAX_FALLBACK_TITLE_LENGTH) return true
    if (GENERIC_NOTIFICATION_TITLE_PATTERN.matches(clean)) return true
    return hasCurrencyAmount(clean)
  }

  private fun resolveSafeFallbackName(
    cleanTitle: String,
    displayName: String,
    direction: Direction,
    hasFooterOnlyDes: Boolean,
    isRegistry: Boolean,
    combinedWithoutFooters: String,
  ): String? {
    if (hasFooterOnlyDes || direction == Direction.AMBIGUOUS) return null
    if (!isRegistry && !hasStructuredBankAlertShape(combinedWithoutFooters)) return null
    if (cleanTitle.isNotEmpty() && !isGenericNotificationTitle(cleanTitle) && isUsableEntityName(cleanTitle)) {
      return cleanTitle
    }
    return displayName
  }

  private fun normalizeGroupedAmount(raw: String): Double? {
    val value = raw.trim()
    if (value.isEmpty()) return null
    val canonical = when {
      value.contains('.') && value.contains(',') -> value.replace(",", "")
      value.contains(',') && GROUPED_THOUSANDS_PATTERN.matches(value) -> value.replace(",", "")
      value.contains(',') -> value.replace(',', '.')
      else -> value
    }
    val parsed = canonical.toDoubleOrNull() ?: return null
    return parsed.takeIf { it.isFinite() && it > 0.0 }
  }

  private fun inferExplicitCurrency(text: String): String? = when {
    EUR_PATTERN.containsMatchIn(text) -> "EUR"
    GBP_PATTERN.containsMatchIn(text) -> "GBP"
    NGN_PATTERN.containsMatchIn(text) || findAmountMatch(text, BARE_N_AMOUNT_PATTERN, true) != null -> "NGN"
    USD_PATTERN.containsMatchIn(text) -> "USD"
    else -> null
  }

  private fun formatCurrency(amount: Double, currency: String): String {
    val magnitude = kotlin.math.abs(amount)
    val whole = magnitude == kotlin.math.truncate(magnitude) && magnitude < Long.MAX_VALUE.toDouble()
    val pattern = if (whole) "#,##0" else "#,##0.00"
    val number = DecimalFormat(pattern, DecimalFormatSymbols(Locale.US)).format(magnitude)
    val prefix = if (amount < 0.0) "-" else ""
    return when (currency.uppercase(Locale.US)) {
      "USD", "CAD", "AUD" -> "$prefix$" + number
      "EUR" -> "$prefix€$number"
      "GBP" -> "$prefix£$number"
      "JPY" -> "$prefix¥$number"
      "NGN" -> "$prefix₦$number"
      "SEK" -> "$prefix$number kr"
      else -> "$prefix$currency $number"
    }
  }

  private fun formatRelativeTime(timestampMs: Long, nowMs: Long): String {
    val diffMs = (nowMs - timestampMs).coerceAtLeast(0L)
    val mins = diffMs / 60_000L
    if (mins < 1L) return "Just now"
    if (mins < 60L) return if (mins == 1L) "1 min ago" else "$mins mins ago"
    val hours = diffMs / 3_600_000L
    if (hours < 24L) return if (hours == 1L) "1 hr ago" else "$hours hrs ago"
    return SimpleDateFormat("MMM dd, HH:mm", Locale.US).format(Date(timestampMs))
  }
}
