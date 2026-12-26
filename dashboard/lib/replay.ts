/**
 * When a delivery may be replayed, and what to tell the person about a replay.
 * Pure (no React, no Next, no API client), so it is unit-tested with node --test.
 *
 * The API's rules, which the dashboard follows so it does not offer a click
 * that can only fail: a replay creates a NEW delivery to the endpoint; it is
 * refused (409) while a delivery of that event to that endpoint is PENDING, or
 * while the endpoint is disabled, and answers 404 if the endpoint is gone. A
 * row in the list is history: only the latest delivery of an endpoint says
 * what a replay would start from.
 */

import type { DeliveryStatus } from './types.ts';

interface DeliveryRow {
  id: string;
  status: DeliveryStatus;
}

/** `undefined` stands for an endpoint that no longer exists. */
type EndpointState = { enabled: boolean } | undefined;

/**
 * The latest delivery of each endpoint, from the event's deliveries as the API
 * lists them (oldest first, so the last one of an endpoint wins). This is also
 * the API's own rule for "replay failed deliveries".
 */
export function latestByEndpoint<
  T extends DeliveryRow & { endpointId: string },
>(deliveries: T[]): Map<string, T> {
  const latest = new Map<string, T>();
  for (const delivery of deliveries) latest.set(delivery.endpointId, delivery);
  return latest;
}

/** What a Server Action hands back to its form: shown next to the button. */
export type ActionState = { ok: boolean; message: string } | null;

export type Eligibility = { ok: true } | { ok: false; reason: string };

/** May this delivery be replayed? If not, the short reason the button shows. */
export function replayEligibility(row: {
  status: DeliveryStatus;
  isLatest: boolean;
  endpoint: EndpointState;
}): Eligibility {
  if (!row.isLatest) return { ok: false, reason: 'A newer delivery exists' };
  if (row.status === 'PENDING') {
    return { ok: false, reason: 'Delivery in progress' };
  }
  if (!row.endpoint) return { ok: false, reason: 'Endpoint was deleted' };
  if (!row.endpoint.enabled) {
    return { ok: false, reason: 'Endpoint is disabled' };
  }
  return { ok: true };
}

/**
 * Is a retry of this delivery waiting, so that "Retry now" has something to
 * bring forward? The API's rule for POST …/retry: the latest delivery of the
 * endpoint, PENDING, with its next attempt still ahead.
 */
export function isWaitingForRetry(
  row: {
    status: DeliveryStatus;
    isLatest: boolean;
    nextAttemptAt: string | null;
  },
  now: number,
): boolean {
  return (
    row.isLatest &&
    row.status === 'PENDING' &&
    row.nextAttemptAt !== null &&
    Date.parse(row.nextAttemptAt) > now
  );
}

/**
 * Should this row be tagged "replayed"? A failed delivery with a newer one to
 * the same endpoint is history: the event has been sent there again.
 */
export function isReplayedFailure(row: {
  status: DeliveryStatus;
  isLatest: boolean;
}): boolean {
  return row.status === 'FAILED' && !row.isLatest;
}

/**
 * What "Replay failed deliveries" would do: the endpoints whose latest delivery
 * FAILED, split into those it would replay (enabled) and those the API skips
 * (disabled or deleted).
 */
export function failedReplaySummary(
  latest: Map<string, DeliveryRow>,
  endpoints: Map<string, { enabled: boolean }>,
): { replayable: number; skipped: number } {
  let replayable = 0;
  let skipped = 0;
  for (const [endpointId, delivery] of latest) {
    if (delivery.status !== 'FAILED') continue;
    if (endpoints.get(endpointId)?.enabled) replayable += 1;
    else skipped += 1;
  }
  return { replayable, skipped };
}

/** The message for an action the API said no to, from its answer. */
export function replayErrorMessage(status: number, message: string): string {
  if (status === 0) return message; // no answer: the client's own wording says why
  if (status === 404) return 'Not found: it was deleted in the meantime.';
  // The API says what is in the way (409), or to try again (429, 503).
  if (status === 409 || status === 429 || status === 503) return message;
  return `The API answered ${status}: ${message}`;
}

export const plural = (n: number, word: string) =>
  `${n} ${word}${n === 1 ? '' : 's'}`;

/** The message for "Replay failed deliveries": what was queued, what was skipped. */
export function replayFailedMessage(queued: number, skipped: number): string {
  const skippedText =
    skipped > 0 ? `${plural(skipped, 'endpoint')} skipped: disabled.` : '';
  if (queued === 0) {
    return skipped > 0
      ? `Nothing replayed: ${skippedText}`
      : 'Nothing to replay.';
  }
  const queuedText = `Replay queued for ${plural(queued, 'endpoint')}.`;
  return skipped > 0 ? `${queuedText} ${skippedText}` : queuedText;
}
