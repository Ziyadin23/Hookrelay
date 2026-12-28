import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { encodeCursor, newerThan, readCursor } from '../common/pagination.js';
import { Prisma } from '../generated/prisma/client.js';
import { DeliveryStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { REPLAY_PRIORITY } from '../queue/queue.constants.js';
import { EventsService } from './events.service.js';
import { disabledEventAbout, isSubscribed } from './subscription.js';

/** How many events one call looks at. Chosen by measuring: see ADR 0013. */
export const REPLAY_BATCH_SIZE = 500;

export interface ReplayMissedResult {
  replayed: number;
  /** Pass as `cursor` to go on; null when there are no more events. */
  nextCursor: string | null;
}

/**
 * Replays everything one endpoint missed: the events it is subscribed to whose
 * latest delivery to it FAILED, or that it never got a delivery of (they
 * arrived while it was disabled, or before it existed).
 */
@Injectable()
export class ReplayMissedService {
  private readonly logger = new Logger(ReplayMissedService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsService,
  ) {}

  /**
   * Looks at the next `batchSize` events from `since` (or after the cursor),
   * oldest first, so that a call is one short transaction however big the
   * backlog is. `batchSize` is a parameter for tests.
   */
  async replayMissed(
    applicationId: string,
    endpointId: string,
    { since, cursor }: { since: Date; cursor?: string },
    batchSize: number = REPLAY_BATCH_SIZE,
  ): Promise<ReplayMissedResult> {
    const after = cursor === undefined ? undefined : readCursor(cursor);

    const batch = await this.prisma.$transaction(async (tx) => {
      // The lock comes first, and every read after it: see lockEndpoint().
      const endpoint = await this.lockEndpoint(tx, applicationId, endpointId);
      // Events of every type. A type filter in the query could walk the whole
      // table to fill a batch, for an endpoint subscribed to a rare type.
      const inRange = { applicationId, createdAt: { gte: since } };
      const events = await tx.event.findMany({
        where: after ? { AND: [inRange, newerThan(after)] } : inRange,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: batchSize,
        select: { id: true, createdAt: true, eventType: true, isTest: true },
      });
      const missed = await this.missedBy(tx, endpoint, events);
      const deliveryIds = await this.insertReplays(tx, endpointId, missed);
      // From the last event looked at, whether or not it was replayed. A batch
      // that isn't full was the last one.
      const nextCursor =
        events.length === batchSize
          ? encodeCursor(events[events.length - 1])
          : null;
      return { deliveryIds, nextCursor, lookedAt: events.length };
    });

    // Only after the commit: a job must never point at a row that might still
    // roll back.
    // One level down: a bulk replay must not stand in front of new events.
    await this.events.enqueueFirstAttempts(batch.deliveryIds, REPLAY_PRIORITY);
    this.logger.log(
      {
        endpointId,
        events: batch.lookedAt,
        replayed: batch.deliveryIds.length,
      },
      'replayed missed events',
    );
    return {
      replayed: batch.deliveryIds.length,
      nextCursor: batch.nextCursor,
    };
  }

  /**
   * Locks the endpoint's row until the transaction ends. Two calls for one
   * endpoint queue up here. In READ COMMITTED each statement sees what had been
   * committed when it began, so the second call, reading only after it has the
   * lock, sees the deliveries the first one made and doesn't make them again.
   *
   * FOR NO KEY UPDATE lets ingestion go on (its foreign key check takes FOR KEY
   * SHARE), but the worker's failure count for this endpoint has to wait, so
   * the transaction must stay short.
   */
  private async lockEndpoint(
    tx: Prisma.TransactionClient,
    applicationId: string,
    endpointId: string,
  ) {
    const [endpoint] = await tx.$queryRaw<
      { id: string; enabled: boolean; eventTypes: string[] }[]
    >`SELECT id, enabled, event_types AS "eventTypes" FROM endpoints
      WHERE id = ${endpointId} AND application_id = ${applicationId}
      FOR NO KEY UPDATE`;
    if (!endpoint) throw new NotFoundException('Endpoint not found');
    if (!endpoint.enabled) {
      throw new ConflictException('Endpoint is disabled; re-enable it first');
    }
    return endpoint;
  }

  /**
   * Of these events, the ids of those the endpoint should have and hasn't: it
   * is subscribed to the type, it is no test event and doesn't say that this
   * endpoint was disabled, and its latest delivery of the event FAILED, or
   * there is none. Delivered and pending ones stay as they are.
   */
  private async missedBy(
    tx: Prisma.TransactionClient,
    endpoint: { id: string; eventTypes: string[] },
    events: { id: string; eventType: string; isTest: boolean }[],
  ): Promise<string[]> {
    const { eventTypes } = endpoint;
    const subscribed = events
      .filter(
        (event) => !event.isTest && isSubscribed(eventTypes, event.eventType),
      )
      .map((event) => event.id);
    // Not the ones that say this endpoint was disabled. Postgres looks into the
    // payloads and returns only ids: a whole batch of payloads could be 128 MB.
    // It is asked which ones ARE about it. "Not about it" in SQL would also drop
    // an event of that type with no endpointId, which compares as NULL.
    const aboutItself = await tx.event.findMany({
      where: { id: { in: subscribed }, ...disabledEventAbout(endpoint.id) },
      select: { id: true },
    });
    const leftOut = new Set(aboutItself.map((event) => event.id));
    const wanted = subscribed.filter((id) => !leftOut.has(id));
    // Read after the events: one that is being ingested right now was either
    // not seen above, or is seen here with its delivery.
    const deliveries = await tx.delivery.findMany({
      where: { endpointId: endpoint.id, eventId: { in: wanted } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { eventId: true, status: true },
    });
    // Oldest first, so for each event the latest one wins.
    const latest = new Map(deliveries.map((d) => [d.eventId, d.status]));
    return wanted.filter((id) => {
      const status = latest.get(id);
      return status === undefined || status === DeliveryStatus.FAILED;
    });
  }

  /**
   * A new delivery of each of these events; returns the delivery ids.
   *
   * The retention purge may be deleting some of them (an old `since`). Its rule
   * is "whoever locks first wins, the other skips" (see retention.ts), so this
   * takes the lock the insert's foreign key check would take, but skips the
   * events the purge holds. Waiting for them would keep the endpoint locked
   * meanwhile, and then fail the foreign key for the whole batch.
   */
  private async insertReplays(
    tx: Prisma.TransactionClient,
    endpointId: string,
    eventIds: string[],
  ): Promise<string[]> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM events WHERE id = ANY(${eventIds}::text[])
      ORDER BY created_at, id
      FOR KEY SHARE SKIP LOCKED`;
    const now = new Date();
    const deliveries = await tx.delivery.createManyAndReturn({
      data: locked.map((event) => ({
        eventId: event.id,
        endpointId,
        isReplay: true,
        nextAttemptAt: now,
      })),
      select: { id: true },
    });
    return deliveries.map((delivery) => delivery.id);
  }
}
