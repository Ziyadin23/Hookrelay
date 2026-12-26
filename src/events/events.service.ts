import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { INVALID_API_KEY_MESSAGE } from '../auth/api-key.js';
import { withDeadline } from '../common/deadline.js';
import { Page, pageArgs, toPage } from '../common/pagination.js';
import {
  isForeignKeyViolation,
  isUniqueViolation,
} from '../common/prisma-errors.js';
import { Prisma } from '../generated/prisma/client.js';
import { DeliveryStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DeliveryQueue } from '../queue/delivery-queue.js';
import { DeliveryJobData } from '../queue/queue.constants.js';
import { CreateEventDto, ListEventsQueryDto } from './dto/event.dto.js';
import { requestFingerprint } from './request-fingerprint.js';

export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** How long a request waits for Redis to take its jobs. */
const QUEUE_DEADLINE_MS = 1000;

/** The foreign key from a delivery to its endpoint (violated if the endpoint is gone). */
const DELIVERY_ENDPOINT_FKEY = 'deliveries_endpoint_id_fkey';

/** The foreign key from an event to its application (violated if the application is gone). */
const EVENT_APPLICATION_FKEY = 'events_application_id_fkey';

/**
 * What `POST /v1/endpoints/:id/test` sends. The type name only describes it:
 * anyone may send an event of this type, so `isTest` is what marks a test.
 * The statistics find test events by this type (an indexed column) before they
 * check `isTest`, so after a rename the older test events would be counted.
 */
export const TEST_EVENT_TYPE = 'hookrelay.test';
const TEST_EVENT_PAYLOAD = { message: 'This is a test event from Hookrelay.' };

const eventSelect = {
  id: true,
  eventType: true,
  payload: true,
  isTest: true,
  createdAt: true,
} satisfies Prisma.EventSelect;

export type EventView = Prisma.EventGetPayload<{ select: typeof eventSelect }>;

/** An event as read for an Idempotency-Key lookup: the view plus its fingerprint. */
type StoredEvent = EventView & { requestFingerprint: string | null };

const deliverySummarySelect = {
  id: true,
  endpointId: true,
  status: true,
  attemptCount: true,
  nextAttemptAt: true,
  lastError: true,
  isReplay: true,
  completedAt: true,
  createdAt: true,
} satisfies Prisma.DeliverySelect;

export interface CreateEventResult {
  event: EventView;
  /** true when an Idempotency-Key matched an earlier event, which is returned instead. */
  replayed: boolean;
}

@Injectable()
export class EventsService {
  private readonly logger = new Logger(EventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: DeliveryQueue,
  ) {}

  async create(
    applicationId: string,
    dto: CreateEventDto,
    idempotencyKey?: string,
  ): Promise<CreateEventResult> {
    const fingerprint = requestFingerprint(dto.eventType, dto.payload);
    if (idempotencyKey) {
      const existing = await this.findByIdempotencyKey(
        applicationId,
        idempotencyKey,
      );
      if (existing) return this.replay(existing, fingerprint);
    }

    let created: { event: EventView; deliveryIds: string[] };
    try {
      created = await this.retryOnceIfEndpointDeleted(applicationId, () =>
        this.insertWithDeliveries(
          {
            applicationId,
            eventType: dto.eventType,
            payload: dto.payload as Prisma.InputJsonObject,
            idempotencyKey,
            requestFingerprint: fingerprint,
          },
          (tx) => this.subscribedEndpointIds(tx, applicationId, dto.eventType),
        ),
      );
    } catch (error) {
      // Two requests with the same key raced past the lookup above. The unique
      // constraint let exactly one insert win; treat it like any key hit.
      // (Also true for the retry above: the failed first run released the key,
      // so another request may have taken it by then.)
      if (idempotencyKey && isUniqueViolation(error)) {
        const winner = await this.findByIdempotencyKey(
          applicationId,
          idempotencyKey,
        );
        if (winner) return this.replay(winner, fingerprint);
      }
      this.throwIfApplicationDeleted(error, applicationId);
      throw error;
    }

    // Only after the transaction committed: a job must never point at a row
    // that might still roll back.
    await this.enqueueFirstAttempts(created.deliveryIds);
    this.logger.log(
      {
        eventId: created.event.id,
        eventType: created.event.eventType,
        deliveries: created.deliveryIds.length,
      },
      'event accepted',
    );
    return { event: created.event, replayed: false };
  }

  /**
   * Stores a test event with one delivery, to this endpoint only, whatever types
   * it is subscribed to. From there it is an ordinary delivery (signed, retried,
   * in the attempt log), so it shows what would happen to a real event.
   *
   * The answer is the event as `get` shows it, read before the job is queued:
   * the delivery is still PENDING in it, however fast the worker is.
   */
  async sendTest(applicationId: string, endpointId: string) {
    let created: { event: EventView; deliveryIds: string[] };
    try {
      created = await this.insertWithDeliveries(
        {
          applicationId,
          eventType: TEST_EVENT_TYPE,
          payload: TEST_EVENT_PAYLOAD,
          isTest: true,
        },
        // Throwing in here rolls the event back: a 404 or 409 stores nothing.
        async (tx) => {
          await this.assertEndpointEnabled(tx, applicationId, endpointId);
          return [endpointId];
        },
      );
    } catch (error) {
      // Deleted since the check above: the same answer as for an unknown one.
      if (isForeignKeyViolation(error, DELIVERY_ENDPOINT_FKEY)) {
        throw new NotFoundException('Endpoint not found');
      }
      this.throwIfApplicationDeleted(error, applicationId);
      throw error;
    }

    const event = await this.get(applicationId, created.event.id);
    await this.enqueueFirstAttempts(created.deliveryIds);
    this.logger.log({ eventId: event.id, endpointId }, 'test event accepted');
    return event;
  }

  /**
   * A key hit: the same request gets the original event back. A different
   * request under the same key is a client bug (e.g. `order-42` for both
   * `order.paid` and `order.refunded`), so refuse it instead of silently
   * dropping the new event. Events stored before fingerprints existed have
   * none, so there is nothing to compare and they replay as before.
   */
  private replay(
    { requestFingerprint: stored, ...event }: StoredEvent,
    fingerprint: string,
  ): CreateEventResult {
    if (stored !== null && stored !== fingerprint) {
      throw new UnprocessableEntityException(
        'Idempotency-Key was already used with a different request',
      );
    }
    return { event, replayed: true };
  }

  /**
   * An endpoint can be deleted after a request has read it but before the
   * request inserts its delivery. Postgres then rejects that INSERT on the
   * foreign key, and the caller gets a 500 for a valid request. So run
   * `attempt` once more: the deleted endpoint is gone from the new read.
   *
   * Retrying rather than locking the endpoint rows (`SELECT ... FOR SHARE`):
   * a share lock writes to every endpoint row on every event, the hot-row
   * contention the load test found, while the retry costs nothing unless the
   * race happens. Only once, because a second violation would take another
   * delete in the same instant; that one surfaces as an error as before.
   *
   * `attempt` must leave nothing behind when it fails (a transaction that
   * rolled back, or one failed statement), so that running it again is safe.
   */
  private async retryOnceIfEndpointDeleted<T>(
    applicationId: string,
    attempt: () => Promise<T>,
  ): Promise<T> {
    try {
      return await attempt();
    } catch (error) {
      if (!isForeignKeyViolation(error, DELIVERY_ENDPOINT_FKEY)) throw error;
      this.logger.log(
        { applicationId },
        'endpoint deleted while in use; retrying once',
      );
      return attempt();
    }
  }

  /**
   * One transaction: the event plus its deliveries, so there is never an event
   * without them. `endpointIds` says which endpoints get one. It is asked after
   * the event is inserted, so a deleted application fails on that insert first
   * (401), not as a missing endpoint.
   */
  private insertWithDeliveries(
    data: Prisma.EventUncheckedCreateInput,
    endpointIds: (tx: Prisma.TransactionClient) => Promise<string[]>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const event = await tx.event.create({ data, select: eventSelect });
      const deliveries = await tx.delivery.createManyAndReturn({
        data: (await endpointIds(tx)).map((endpointId) => ({
          eventId: event.id,
          endpointId,
          nextAttemptAt: event.createdAt,
        })),
        select: { id: true },
      });
      return { event, deliveryIds: deliveries.map((d) => d.id) };
    });
  }

  /** Every enabled endpoint of the application that is subscribed to this type. */
  private async subscribedEndpointIds(
    tx: Prisma.TransactionClient,
    applicationId: string,
    eventType: string,
  ): Promise<string[]> {
    const endpoints = await tx.endpoint.findMany({
      where: {
        applicationId,
        enabled: true,
        // [] means "all types"
        OR: [
          { eventTypes: { isEmpty: true } },
          { eventTypes: { has: eventType } },
        ],
      },
      select: { id: true },
    });
    return endpoints.map((endpoint) => endpoint.id);
  }

  /**
   * The application was deleted after the API-key guard found it: its key is
   * unknown now, so answer as the guard would have.
   */
  private throwIfApplicationDeleted(
    error: unknown,
    applicationId: string,
  ): void {
    if (!isForeignKeyViolation(error, EVENT_APPLICATION_FKEY)) return;
    this.logger.log({ applicationId }, 'application deleted during ingest');
    throw new UnauthorizedException(INVALID_API_KEY_MESSAGE);
  }

  /**
   * If Redis is down the event is still safely stored: its deliveries stay
   * PENDING and the reconciler enqueues them once Redis is back. So a failure
   * here is logged, not returned to the client.
   *
   * We stop waiting after QUEUE_DEADLINE_MS (see withDeadline). An enqueue that
   * timed out keeps running in the background and may still succeed; job IDs
   * make a duplicate harmless.
   */
  async enqueueFirstAttempts(
    deliveryIds: string[],
    priority?: number,
  ): Promise<void> {
    try {
      const result = await withDeadline(
        this.queue.enqueue(
          deliveryIds.map((deliveryId) => ({
            deliveryId,
            attemptNumber: 1,
            priority,
          })),
        ),
        QUEUE_DEADLINE_MS,
      );
      if (result === 'timeout') {
        this.logger.warn(
          { deliveryIds, deadlineMs: QUEUE_DEADLINE_MS },
          'enqueue timed out; the reconciler will pick these up',
        );
      }
    } catch (error) {
      this.logger.warn(
        { deliveryIds, error: String(error) },
        'enqueue failed; the reconciler will pick these up',
      );
    }
  }

  /**
   * Keys are unique per application forever (a DB constraint), but only honoured
   * for 24h. So first release the key from any event older than that, then look up.
   */
  private async findByIdempotencyKey(
    applicationId: string,
    idempotencyKey: string,
  ): Promise<StoredEvent | null> {
    await this.prisma.event.updateMany({
      where: {
        applicationId,
        idempotencyKey,
        createdAt: { lt: new Date(Date.now() - IDEMPOTENCY_WINDOW_MS) },
      },
      data: { idempotencyKey: null },
    });
    return this.prisma.event.findUnique({
      where: {
        applicationId_idempotencyKey: { applicationId, idempotencyKey },
      },
      select: { ...eventSelect, requestFingerprint: true },
    });
  }

  /** Newest first, each with a count of its deliveries per status. */
  async list(
    applicationId: string,
    query: ListEventsQueryDto,
  ): Promise<
    Page<EventView & { deliveryCounts: Record<DeliveryStatus, number> }>
  > {
    const rows = await this.prisma.event.findMany({
      select: { ...eventSelect, deliveries: { select: { status: true } } },
      ...pageArgs(query, { applicationId, eventType: query.eventType }),
    });
    const page = toPage(rows, query.limit);
    return {
      ...page,
      data: page.data.map(({ deliveries, ...event }) => ({
        ...event,
        deliveryCounts: countByStatus(deliveries.map((d) => d.status)),
      })),
    };
  }

  /** The event plus where it is going and how far each delivery got. */
  async get(applicationId: string, id: string) {
    const event = await this.prisma.event.findFirst({
      where: { id, applicationId },
      select: {
        ...eventSelect,
        deliveries: {
          select: deliverySummarySelect,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        },
      },
    });
    if (!event) throw new NotFoundException('Event not found');
    return event;
  }

  /**
   * Manual replay of a dead-lettered event: a NEW delivery (with a fresh retry
   * schedule) to every endpoint whose latest delivery of this event FAILED.
   * The failed delivery and its attempts stay as history. Disabled endpoints
   * are skipped and listed, since a delivery to them would fail immediately.
   */
  replayFailed(applicationId: string, eventId: string) {
    // One of those endpoints may be deleted while this runs. Everything is read
    // again on the retry, so the deleted one (and its deliveries) is just gone.
    return this.retryOnceIfEndpointDeleted(applicationId, () =>
      this.replayFailedOnce(applicationId, eventId),
    );
  }

  private async replayFailedOnce(applicationId: string, eventId: string) {
    const event = await this.get(applicationId, eventId);
    const latestByEndpoint = new Map<
      string,
      (typeof event.deliveries)[number]
    >();
    for (const delivery of event.deliveries) {
      latestByEndpoint.set(delivery.endpointId, delivery); // oldest first: last wins
    }
    const failedEndpointIds = [...latestByEndpoint.values()]
      .filter((d) => d.status === DeliveryStatus.FAILED)
      .map((d) => d.endpointId);

    const { enabledIds, disabledIds } = await this.splitExistingByEnabled(
      applicationId,
      failedEndpointIds,
    );
    const deliveries = await this.createReplays(eventId, enabledIds);
    return { data: deliveries, skippedDisabledEndpointIds: disabledIds };
  }

  /**
   * One read of the endpoints that still exist, split by `enabled`. Asking for
   * the enabled ones only would make an endpoint deleted since the event was
   * read look disabled, because it is missing from that answer too. Here a
   * deleted endpoint is in neither list.
   */
  private async splitExistingByEnabled(
    applicationId: string,
    endpointIds: string[],
  ) {
    const existing = await this.prisma.endpoint.findMany({
      where: { id: { in: endpointIds }, applicationId },
      select: { id: true, enabled: true },
    });
    return {
      enabledIds: existing.filter((e) => e.enabled).map((e) => e.id),
      disabledIds: existing.filter((e) => !e.enabled).map((e) => e.id),
    };
  }

  /**
   * Replays this event to one endpoint, whatever happened before (also to an
   * endpoint added after the event, e.g. to backfill it). Refused while a
   * delivery to that endpoint is still in progress, or if it is disabled.
   */
  async replayToEndpoint(
    applicationId: string,
    eventId: string,
    endpointId: string,
  ) {
    await this.get(applicationId, eventId);
    await this.assertEndpointEnabled(this.prisma, applicationId, endpointId);
    const inProgress = await this.prisma.delivery.count({
      where: { eventId, endpointId, status: DeliveryStatus.PENDING },
    });
    if (inProgress > 0) {
      throw new ConflictException(
        'A delivery of this event to this endpoint is already in progress',
      );
    }
    try {
      const [delivery] = await this.createReplays(eventId, [endpointId]);
      return delivery;
    } catch (error) {
      // Deleted since the check above: the same answer as for an unknown one.
      if (isForeignKeyViolation(error, DELIVERY_ENDPOINT_FKEY)) {
        throw new NotFoundException('Endpoint not found');
      }
      throw error;
    }
  }

  /**
   * Brings forward the next attempt of the latest delivery of this event to this
   * endpoint, if it is waiting for a retry. No attempt is added, and the rest of
   * the schedule stays.
   *
   * Refused when nothing is waiting. A delivery that is due (being sent, or its
   * job asleep for a rate-limit or concurrency slot) has nothing to bring
   * forward, so this is no way around the limits.
   */
  async retryNow(applicationId: string, eventId: string, endpointId: string) {
    const event = await this.get(applicationId, eventId);
    await this.assertEndpointEnabled(this.prisma, applicationId, endpointId);
    // Oldest first, so the last one is the latest.
    const latest = event.deliveries.findLast(
      (d) => d.endpointId === endpointId,
    );
    // Only a recorded failure puts the due time of a delivery in the future.
    if (
      latest?.status !== DeliveryStatus.PENDING ||
      !latest.nextAttemptAt ||
      latest.nextAttemptAt <= new Date()
    ) {
      throw new ConflictException(
        'No retry is waiting: the latest delivery of this event to this endpoint has finished, or its next attempt is already due',
      );
    }
    const { id, attemptCount } = latest;

    // Redis first. The other way round, a failure here would leave the row saying
    // "due now" while the job still sleeps: the reconciler finds that job in the
    // queue and leaves it alone, so the retry would silently wait for its old time.
    await this.bringJobForward({
      deliveryId: id,
      attemptNumber: attemptCount + 1,
    });

    // Only if that attempt hasn't been recorded meanwhile (the job may have run
    // already): the due time of the attempt after it must not be overwritten.
    await this.prisma.delivery.updateMany({
      where: { id, status: DeliveryStatus.PENDING, attemptCount },
      data: { nextAttemptAt: new Date() },
    });
    return this.prisma.delivery.findUniqueOrThrow({
      where: { id },
      select: deliverySummarySelect,
    });
  }

  /** Runs this attempt's job now; 503 if Redis doesn't confirm it in time. */
  private async bringJobForward(job: DeliveryJobData): Promise<void> {
    try {
      const result = await withDeadline(
        this.queue.runNow(job),
        QUEUE_DEADLINE_MS,
      );
      if (result !== 'timeout') return;
      // It may still go through in the background. That is harmless: the attempt
      // then runs earlier than the row says.
      this.logger.warn(
        { ...job, deadlineMs: QUEUE_DEADLINE_MS },
        'bringing the retry forward timed out',
      );
    } catch (error) {
      this.logger.warn(
        { ...job, error: String(error) },
        'could not bring the retry forward',
      );
    }
    throw new ServiceUnavailableException(
      'The queue did not confirm the retry; try again in a moment',
    );
  }

  /** 404 for an endpoint this application doesn't have, 409 for a disabled one. */
  private async assertEndpointEnabled(
    db: Prisma.TransactionClient,
    applicationId: string,
    endpointId: string,
  ): Promise<void> {
    const endpoint = await db.endpoint.findFirst({
      where: { id: endpointId, applicationId },
      select: { enabled: true },
    });
    if (!endpoint) throw new NotFoundException('Endpoint not found');
    if (!endpoint.enabled) {
      throw new ConflictException('Endpoint is disabled; re-enable it first');
    }
  }

  private async createReplays(eventId: string, endpointIds: string[]) {
    if (endpointIds.length === 0) return [];
    const now = new Date();
    let deliveries;
    try {
      deliveries = await this.prisma.delivery.createManyAndReturn({
        data: endpointIds.map((endpointId) => ({
          eventId,
          endpointId,
          isReplay: true,
          nextAttemptAt: now,
        })),
        select: deliverySummarySelect,
      });
    } catch (error) {
      // The caller checked the event exists, but the retention purge can delete
      // it before this INSERT commits; the foreign key then rejects the insert.
      if (isForeignKeyViolation(error, 'deliveries_event_id_fkey')) {
        throw new NotFoundException('Event not found');
      }
      throw error;
    }
    await this.enqueueFirstAttempts(deliveries.map((d) => d.id));
    return deliveries;
  }

  /** Every HTTP attempt made for this event, across all its endpoints, oldest first. */
  async listAttempts(applicationId: string, id: string) {
    await this.get(applicationId, id);
    const attempts = await this.prisma.deliveryAttempt.findMany({
      where: { delivery: { eventId: id } },
      orderBy: [{ createdAt: 'asc' }, { attemptNumber: 'asc' }],
      select: {
        id: true,
        deliveryId: true,
        attemptNumber: true,
        outcome: true,
        statusCode: true,
        responseTimeMs: true,
        responseBody: true,
        error: true,
        createdAt: true,
        delivery: { select: { endpointId: true } },
      },
    });
    return {
      data: attempts.map(({ delivery, ...attempt }) => ({
        ...attempt,
        endpointId: delivery.endpointId,
      })),
    };
  }
}

function countByStatus(
  statuses: DeliveryStatus[],
): Record<DeliveryStatus, number> {
  const counts = { PENDING: 0, SUCCEEDED: 0, FAILED: 0 };
  for (const status of statuses) counts[status] += 1;
  return counts;
}
