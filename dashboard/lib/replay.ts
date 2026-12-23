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

/**
 * The ids of the rows that are the latest delivery of their event, in a list
 * of ONE endpoint's deliveries, newest first: the first row of each event. A
 * row that is not in the set has a newer delivery to the same endpoint.
 */
export function latestRowIds(
  deliveries: { id: string; eventId: string }[],
): Set<string> {
  const seenEvents = new Set<string>();
  const ids = new Set<string>();
  for (const { id, eventId } of deliveries) {
    if (seenEvents.has(eventId)) continue;
    seenEvents.add(eventId);
    ids.add(id);
  }
  return ids;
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

/** The message for a failed replay or enable/disable, from the API's answer. */
export function replayErrorMessage(status: number, message: string): string {
  if (status === 0) return message; // no answer: the client's own wording says why
  if (status === 404) return 'Not found: it was deleted in the meantime.';
  if (status === 409) return message; // the API says what is in the way
  return `The API answered ${status}: ${message}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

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
