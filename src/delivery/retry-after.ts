/** The longest a receiver can hold a delivery back, however long it asks for. */
export const MAX_RETRY_AFTER_MS = 24 * 3_600_000;

/** Whole seconds. More than nine digits (31 years) is not a real wait. */
const SECONDS = /^\d{1,9}$/;

/**
 * The one date format an HTTP sender may write (IMF-fixdate, RFC 9110 §5.6.7):
 * "Sun, 06 Nov 1994 08:49:37 GMT". The shape is checked first because
 * Date.parse takes far more than HTTP does: to it "2030", "1.5" and "-3" are
 * dates too. The two obsolete formats are not read: no current server sends
 * them, and ignoring one only means we keep to our own schedule.
 */
const HTTP_DATE =
  /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * A Retry-After header as milliseconds to wait from `now`: whole seconds, or
 * the time left until an HTTP date (0 if it has passed). Undefined if there is
 * no header or it can't be read; the retry is then scheduled as if the receiver
 * had said nothing.
 */
export function parseRetryAfter(
  value: string | null,
  now: number = Date.now(),
): number | undefined {
  if (value === null) return undefined;
  if (SECONDS.test(value)) return Number(value) * 1000;
  if (!HTTP_DATE.test(value)) return undefined;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * How long to wait before a retry: our own (jittered) delay, plus what the
 * receiver asked for, if anything.
 *
 * The sum, not the longer of the two. With "the longer", every delivery that
 * was told "60 seconds" would come back in the same instant, the thundering
 * herd that full jitter exists to prevent (ADR 0004). With the sum none comes
 * back early, and they stay spread out.
 */
export function addRetryAfter(ownDelayMs: number, askedMs: number = 0): number {
  return ownDelayMs + Math.min(askedMs, MAX_RETRY_AFTER_MS);
}
