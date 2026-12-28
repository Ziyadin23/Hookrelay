/**
 * Which endpoints get an event of a type. An endpoint names the types it wants
 * in `eventTypes`; an empty list means all of them, except those that have to be
 * named (see inAllTypes). Who sent the event makes no difference.
 *
 * The rule is needed twice, so both forms are here, side by side: as a query,
 * to pick the endpoints of a new event in the database, and as a function, for
 * "replay missed events" to pick the events of one endpoint.
 * test/subscription.e2e-spec.ts checks that the two agree.
 */
import type { Prisma } from '../generated/prisma/client.js';

/** What Hookrelay sends when it disables an endpoint (ADR 0016). */
export const ENDPOINT_DISABLED_EVENT_TYPE = 'hookrelay.endpoint.disabled';

/**
 * Does "all types" include this one? Not the event about a disabled endpoint: a
 * receiver that asked for everything doesn't know a type that Hookrelay adds. It
 * might answer 4xx, and we would disable it because of our own message.
 */
function inAllTypes(eventType: string): boolean {
  return eventType !== ENDPOINT_DISABLED_EVENT_TYPE;
}

/** Does an endpoint with these `eventTypes` get an event of this type? */
export function isSubscribed(eventTypes: string[], eventType: string): boolean {
  if (eventTypes.length === 0) return inAllTypes(eventType);
  return eventTypes.includes(eventType);
}

/** The same rule as a condition on endpoints. */
export function subscribedTo(eventType: string): Prisma.EndpointWhereInput {
  const named = { eventTypes: { has: eventType } };
  if (!inAllTypes(eventType)) return named;
  return { OR: [{ eventTypes: { isEmpty: true } }, named] };
}

/**
 * The events that say this endpoint was disabled: Hookrelay's own, and one of
 * that type from a producer that names it. "Replay missed events" leaves them
 * out. The endpoint never got one, because it was disabled by then, and a
 * replay would deliver it just when the endpoint works again.
 */
export function disabledEventAbout(endpointId: string): Prisma.EventWhereInput {
  return {
    eventType: ENDPOINT_DISABLED_EVENT_TYPE,
    payload: { path: ['endpointId'], equals: endpointId },
  };
}
