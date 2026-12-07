import { Injectable, Logger } from '@nestjs/common';
import { DeliveryStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DeliveryQueue } from '../queue/delivery-queue.js';

/** A PENDING delivery this far past its due time has probably lost its job. */
export const STUCK_AFTER_MS = 60_000;
const BATCH_SIZE = 500;

/**
 * Safety net for the "dual write" problem: we can't commit to Postgres and
 * enqueue in Redis atomically. If the API or worker dies between the two, or
 * Redis loses data, a delivery is left PENDING with no job. This finds such
 * deliveries and enqueues them again.
 *
 * Re-enqueuing is always safe: job IDs are deterministic (BullMQ ignores
 * duplicates) and the worker checks Postgres before acting.
 */
@Injectable()
export class Reconciler {
  private readonly logger = new Logger(Reconciler.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: DeliveryQueue,
  ) {}

  async reconcile(now: Date = new Date()): Promise<number> {
    const stuck = await this.prisma.delivery.findMany({
      where: {
        status: DeliveryStatus.PENDING,
        nextAttemptAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) },
      },
      select: { id: true, attemptCount: true },
      orderBy: { nextAttemptAt: 'asc' },
      take: BATCH_SIZE,
    });
    await this.queue.enqueue(
      stuck.map((d) => ({
        deliveryId: d.id,
        attemptNumber: d.attemptCount + 1,
      })),
    );
    if (stuck.length > 0) {
      this.logger.warn({ count: stuck.length }, 're-enqueued stuck deliveries');
    }
    return stuck.length;
  }
}
