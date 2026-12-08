import { Injectable, Logger } from '@nestjs/common';
import { DeliveryStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DeliveryQueue } from '../queue/delivery-queue.js';

/** A PENDING delivery this far past its due time has probably lost its job. */
export const STUCK_AFTER_MS = 60_000;
export const BATCH_SIZE = 500;
/** Caps the work of one tick; the next tick carries on from where this one stopped. */
export const MAX_BATCHES_PER_TICK = 20;

interface Position {
  nextAttemptAt: Date;
  id: string;
}

/**
 * Safety net for the "dual write" problem: we can't commit to Postgres and
 * enqueue in Redis atomically. If the API or worker dies between the two, or
 * Redis loses data, a delivery is left PENDING with no job. This finds such
 * deliveries and enqueues them again.
 *
 * "Overdue" alone doesn't mean "lost": under load, or behind an endpoint's
 * rate limit, a delivery can be overdue while its job is still waiting in
 * Redis. So each overdue delivery is checked against the queue, and the scan
 * pages through all of them (oldest first) instead of re-reading the same
 * oldest rows every tick, which let a backlog hide the deliveries that really
 * lost their job.
 *
 * Re-enqueuing is always safe: job IDs are deterministic (BullMQ ignores
 * duplicates) and the worker checks Postgres before acting.
 */
@Injectable()
export class Reconciler {
  private readonly logger = new Logger(Reconciler.name);
  /** Where the previous tick stopped, if it hit MAX_BATCHES_PER_TICK. */
  private resumeAfter: Position | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: DeliveryQueue,
  ) {}

  /** Returns how many deliveries had lost their job and were re-enqueued. */
  async reconcile(now: Date = new Date()): Promise<number> {
    const overdueBefore = new Date(now.getTime() - STUCK_AFTER_MS);
    let after = this.resumeAfter;
    let requeued = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_TICK; batch++) {
      const rows = await this.overdue(overdueBefore, after);
      const lost = await this.queue.missing(
        rows.map((d) => ({
          deliveryId: d.id,
          attemptNumber: d.attemptCount + 1,
        })),
      );
      await this.queue.enqueue(lost);
      requeued += lost.length;

      if (rows.length < BATCH_SIZE) {
        after = undefined; // reached the end: next tick starts from the oldest
        break;
      }
      const last = rows[rows.length - 1];
      after = { nextAttemptAt: last.nextAttemptAt as Date, id: last.id };
    }
    this.resumeAfter = after;

    if (requeued > 0) {
      this.logger.warn({ count: requeued }, 're-enqueued lost deliveries');
    }
    return requeued;
  }

  /** One page of overdue PENDING deliveries, ordered by (nextAttemptAt, id). */
  private overdue(before: Date, after: Position | undefined) {
    return this.prisma.delivery.findMany({
      where: {
        status: DeliveryStatus.PENDING,
        nextAttemptAt: { lt: before },
        ...(after && {
          OR: [
            { nextAttemptAt: { gt: after.nextAttemptAt } },
            { nextAttemptAt: after.nextAttemptAt, id: { gt: after.id } },
          ],
        }),
      },
      select: { id: true, attemptCount: true, nextAttemptAt: true },
      orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }],
      take: BATCH_SIZE,
    });
  }
}
