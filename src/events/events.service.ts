import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Page, pageArgs, toPage } from '../common/pagination.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DeliveryQueue } from '../queue/delivery-queue.js';
import { CreateEventDto, ListEventsQueryDto } from './dto/event.dto.js';

export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

const eventSelect = {
  id: true,
  eventType: true,
  payload: true,
  createdAt: true,
} satisfies Prisma.EventSelect;

export type EventView = Prisma.EventGetPayload<{ select: typeof eventSelect }>;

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
    if (idempotencyKey) {
      const existing = await this.findByIdempotencyKey(
        applicationId,
        idempotencyKey,
      );
      if (existing) return { event: existing, replayed: true };
    }

    let created: { event: EventView; deliveryIds: string[] };
    try {
      created = await this.insertWithDeliveries(
        applicationId,
        dto,
        idempotencyKey,
      );
    } catch (error) {
      // Two requests with the same key raced past the lookup above. The unique
      // constraint let exactly one insert win; return the winner's event.
      if (idempotencyKey && isUniqueViolation(error)) {
        const winner = await this.findByIdempotencyKey(
          applicationId,
          idempotencyKey,
        );
        if (winner) return { event: winner, replayed: true };
      }
      throw error;
    }

    // Only after the transaction committed: a job must never point at a row
    // that might still roll back.
    await this.enqueueFirstAttempts(created.deliveryIds);
    return { event: created.event, replayed: false };
  }

  /**
   * One transaction: the event plus a delivery row for every enabled endpoint
   * subscribed to its type. There is never an event without its deliveries.
   */
  private insertWithDeliveries(
    applicationId: string,
    dto: CreateEventDto,
    idempotencyKey?: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const event = await tx.event.create({
        data: {
          applicationId,
          eventType: dto.eventType,
          payload: dto.payload as Prisma.InputJsonObject,
          idempotencyKey,
        },
        select: eventSelect,
      });
      const endpoints = await tx.endpoint.findMany({
        where: {
          applicationId,
          enabled: true,
          // [] means "all types"
          OR: [
            { eventTypes: { isEmpty: true } },
            { eventTypes: { has: dto.eventType } },
          ],
        },
        select: { id: true },
      });
      const deliveries = await tx.delivery.createManyAndReturn({
        data: endpoints.map((endpoint) => ({
          eventId: event.id,
          endpointId: endpoint.id,
          nextAttemptAt: event.createdAt,
        })),
        select: { id: true },
      });
      return { event, deliveryIds: deliveries.map((d) => d.id) };
    });
  }

  /**
   * If Redis is down the event is still safely stored: its deliveries stay
   * PENDING and the reconciler enqueues them once Redis is back. So a failure
   * here is logged, not returned to the client.
   */
  private async enqueueFirstAttempts(deliveryIds: string[]): Promise<void> {
    try {
      await this.queue.enqueue(
        deliveryIds.map((deliveryId) => ({ deliveryId, attemptNumber: 1 })),
      );
    } catch (error) {
      this.logger.warn(
        `Enqueue failed for ${deliveryIds.length} deliveries; the reconciler will retry: ${String(error)}`,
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
  ): Promise<EventView | null> {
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
      select: eventSelect,
    });
  }

  async list(
    applicationId: string,
    query: ListEventsQueryDto,
  ): Promise<Page<EventView>> {
    const rows = await this.prisma.event.findMany({
      where: { applicationId, eventType: query.eventType },
      select: eventSelect,
      ...pageArgs(query),
    });
    return toPage(rows, query.limit);
  }

  /** The event plus where it is going and how far each delivery got. */
  async get(applicationId: string, id: string) {
    const event = await this.prisma.event.findFirst({
      where: { id, applicationId },
      select: {
        ...eventSelect,
        deliveries: {
          select: {
            id: true,
            endpointId: true,
            status: true,
            attemptCount: true,
            nextAttemptAt: true,
            lastError: true,
            isReplay: true,
            completedAt: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!event) throw new NotFoundException('Event not found');
    return event;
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
