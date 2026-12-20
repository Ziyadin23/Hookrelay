import type { DeliverySummary } from './types.ts';

/** Poll only while some delivery's next attempt is due within this long. */
export const POLL_WINDOW_MS = 60_000;

/**
 * Should the event page re-fetch now? Not in a hidden tab, and not while every
 * pending delivery is waiting out a long backoff: nothing new can show up.
 * A pending delivery with no `nextAttemptAt` is unexpected, so we keep polling.
 */
export function shouldPoll(
  deliveries: Pick<DeliverySummary, 'status' | 'nextAttemptAt'>[],
  tabHidden: boolean,
  now: number,
): boolean {
  if (tabHidden) return false;
  return deliveries.some(
    (d) =>
      d.status === 'PENDING' &&
      (d.nextAttemptAt === null ||
        Date.parse(d.nextAttemptAt) <= now + POLL_WINDOW_MS),
  );
}
