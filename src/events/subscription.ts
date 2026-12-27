/**
 * Which endpoints get an event of a type. An endpoint names the types it wants
 * in `eventTypes`; an empty list means all of them.
 *
 * The rule is needed twice, so both forms are here, side by side: as a query,
 * for ingestion to pick the endpoints in the database, and as a function, for
 * "replay missed events" to pick the events of one endpoint.
 * test/subscription.e2e-spec.ts checks that the two agree.
 */
import type { Prisma } from '../generated/prisma/client.js';

/** Does an endpoint with these `eventTypes` get an event of this type? */
export function isSubscribed(eventTypes: string[], eventType: string): boolean {
  return eventTypes.length === 0 || eventTypes.includes(eventType);
}

/** The same rule as a condition on endpoints. */
export function subscribedTo(eventType: string): Prisma.EndpointWhereInput {
  return {
    OR: [{ eventTypes: { isEmpty: true } }, { eventTypes: { has: eventType } }],
  };
}
