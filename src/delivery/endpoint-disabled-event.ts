/**
 * The event Hookrelay stores when it disables an endpoint, so that somebody
 * learns about it (ADR 0016). From there it is an ordinary event: delivered to
 * the endpoints that are subscribed to its type, signed, retried, in the attempt
 * log.
 */
import {
  ENDPOINT_DISABLED_EVENT_TYPE,
  subscribedTo,
} from '../events/subscription.js';
import type { Prisma } from '../generated/prisma/client.js';
import { EndpointType } from '../generated/prisma/enums.js';
import type { EnvelopeSource } from './envelope.js';

/** How much of an address the chat message shows. */
const MAX_ADDRESS_LENGTH = 200;

/** What of the disabled endpoint goes into the event. No secret is read. */
export const disabledEndpointSelect = {
  id: true,
  applicationId: true,
  type: true,
  url: true,
  telegramChatId: true,
  description: true,
} satisfies Prisma.EndpointSelect;

export type DisabledEndpoint = Prisma.EndpointGetPayload<{
  select: typeof disabledEndpointSelect;
}>;

/**
 * The event's payload. It goes to another place than the endpoint's own
 * webhooks, so of a URL it keeps only what is left without user info, query and
 * fragment: a token may be in those.
 */
export function endpointDisabledPayload(
  endpoint: DisabledEndpoint,
  reason: string,
  disabledAt: Date,
) {
  return {
    endpointId: endpoint.id,
    destination:
      endpoint.type === EndpointType.TELEGRAM
        ? endpoint.telegramChatId
        : withoutCredentials(endpoint.url),
    description: endpoint.description,
    reason,
    disabledAt: disabledAt.toISOString(),
  };
}

/**
 * The event for a chat, where a person reads it: sentences instead of JSON.
 * Null for any other event, and for one of this type with another payload (a
 * producer can send that too).
 */
export function endpointDisabledMessage(event: EnvelopeSource): string | null {
  if (event.eventType !== ENDPOINT_DISABLED_EVENT_TYPE) return null;
  const { endpointId, destination, description, reason } = (event.payload ??
    {}) as Record<string, unknown>;
  if (typeof endpointId !== 'string' || typeof reason !== 'string') return null;

  const name =
    typeof description === 'string' && description ? `“${description}”` : '';
  const address = typeof destination === 'string' ? shortened(destination) : '';
  // By its name and address; by its id if it has neither.
  const endpoint =
    name && address ? `${name} (${address})` : name || address || endpointId;
  return [
    `⚠️ Hookrelay disabled the endpoint ${endpoint}.`,
    `Reason: ${reason}.`,
    `at: ${event.createdAt.toISOString()}`,
  ].join('\n');
}

/**
 * A long URL (letters outside ASCII take several characters each, once encoded)
 * would push the reason out of the message, which Telegram cuts at 4096. Only
 * the message is shortened: the event's JSON keeps the whole address.
 */
function shortened(address: string): string {
  // By characters: slice() on the text itself could cut an emoji in half.
  const characters = Array.from(address);
  if (characters.length <= MAX_ADDRESS_LENGTH) return address;
  return `${characters.slice(0, MAX_ADDRESS_LENGTH).join('')}…`;
}

/**
 * Null for a URL that can't be taken apart (stored before such URLs were
 * refused): better no destination than one that may hold a token.
 */
function withoutCredentials(url: string | null): string | null {
  const parsed = URL.parse(url ?? '');
  if (!parsed) return null;
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.href;
}

/**
 * Stores the event and its deliveries in the transaction that disabled the
 * endpoint, so both are committed or neither is (a transactional outbox).
 * Returns the delivery ids, to be queued after the commit.
 *
 * That transaction also records an attempt whose request is already out. If
 * anything here made it fail, the request would be sent again (see
 * RecordFailedError).
 */
export async function storeEndpointDisabledEvent(
  tx: Prisma.TransactionClient,
  endpoint: DisabledEndpoint,
  reason: string,
  disabledAt: Date,
): Promise<string[]> {
  const { applicationId } = endpoint;
  const event = await tx.event.create({
    data: {
      applicationId,
      eventType: ENDPOINT_DISABLED_EVENT_TYPE,
      payload: endpointDisabledPayload(endpoint, reason, disabledAt),
    },
    select: { id: true },
  });
  const deliveries = await tx.delivery.createManyAndReturn({
    data: (await lockSubscribers(tx, applicationId)).map((endpointId) => ({
      eventId: event.id,
      endpointId,
      nextAttemptAt: disabledAt,
    })),
    select: { id: true },
  });
  return deliveries.map((delivery) => delivery.id);
}

/**
 * The endpoints that get the event, locked until the commit so that none can be
 * deleted before its delivery is in: that would break the delivery's foreign
 * key. FOR KEY SHARE is the lock the foreign key check takes anyway. Only a
 * delete holds a lock that conflicts with it, and SKIP LOCKED leaves out an
 * endpoint that is being deleted right now instead of waiting for it. So this
 * never waits for an endpoint, and can't deadlock over one.
 */
async function lockSubscribers(
  tx: Prisma.TransactionClient,
  applicationId: string,
): Promise<string[]> {
  const subscribers = await tx.endpoint.findMany({
    where: {
      applicationId,
      enabled: true,
      ...subscribedTo(ENDPOINT_DISABLED_EVENT_TYPE),
    },
    select: { id: true },
  });
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM endpoints
    WHERE id = ANY(${subscribers.map((endpoint) => endpoint.id)}::text[])
    FOR KEY SHARE SKIP LOCKED`;
  return locked.map((endpoint) => endpoint.id);
}
