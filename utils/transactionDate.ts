// Transaction date guard rails (Phase 21, Issue 7).
//
// One rule for every path that accepts a transaction date from a person: a
// completed transaction is never in the future. It is pure and takes `now` as a
// parameter so a test can pin the boundary instead of racing the clock.
//
// The tolerance exists because a device clock and a picker can disagree by a few
// seconds at the moment of saving. It is deliberately small: a minute of skew is
// accepted, an accidentally tapped date nineteen days ahead is clamped back.

export const FUTURE_DATE_TOLERANCE_MS = 60_000;

export function futureTransactionDateCeiling(now = Date.now()): number {
  return now + FUTURE_DATE_TOLERANCE_MS;
}

// True only for a finite timestamp beyond the tolerance. A non-finite value is
// not "in the future", it is not a date at all, so it is reported separately by
// clampTransactionDate returning null rather than being folded into this answer.
export function isFutureTransactionDate(date: number, now = Date.now()): boolean {
  return Number.isFinite(date) && date > futureTransactionDateCeiling(now);
}

// The value to persist. A non-finite timestamp has no honest reading, so the
// caller is told so with null and decides what to show. A timestamp inside the
// clock-skew tolerance is kept as entered; anything beyond it is pulled back to
// `now`, the latest instant a completed transaction can have.
export function clampTransactionDate(date: number, now = Date.now()): number | null {
  if (!Number.isFinite(date)) return null;
  return date > futureTransactionDateCeiling(now) ? now : date;
}
