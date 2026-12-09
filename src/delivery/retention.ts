import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EnvironmentVariables } from '../config/env.validation.js';
import { DeliveryStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Events deleted per statement. Small enough that no single DELETE holds its
 * locks for long (each event takes its deliveries and attempts with it).
 */
export const RETENTION_BATCH_SIZE = 1000;

/**
 * Options for the per-batch interactive transaction. Prisma's defaults
 * (timeout 5s, maxWait 2s) are too tight here, and a timeout is not harmless:
 * the batch rolls back, and the next run picks the same oldest rows and times
 * out again, so retention would never make progress.
 *  - timeout: a batch can legitimately be slow. Deleting 1000 events cascades
 *    through their deliveries and attempts (tens of thousands of rows), and
 *    the FOR UPDATE can wait behind a replay's short transaction. We expect
 *    seconds at worst, so 60s leaves roughly 10x headroom while still
 *    bounding a truly stuck batch, so the locks are not held forever.
 *  - maxWait: how long to wait for a pooled connection before the transaction
 *    starts. The worker's delivery jobs share the pool, so allow a busy spell
 *    (10s) rather than failing the whole purge run on a brief spike.
 */
export const RETENTION_TX_OPTIONS = { timeout: 60_000, maxWait: 10_000 };

/**
 * Deletes events older than EVENT_RETENTION_DAYS; without it `events`,
 * `deliveries` and `delivery_attempts` grow forever. Foreign keys cascade, so
 * deleting an event also deletes its deliveries and their attempts.
 *
 * An event that still has a PENDING delivery is kept however old it is (e.g.
 * it was just replayed): deleting it would silently cancel that delivery.
 * It becomes deletable on a later run, once the delivery has finished.
 */
@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvironmentVariables, true>,
  ) {}

  /** Returns how many events were deleted. `batchSize` is a parameter for tests. */
  async purge(
    now: Date = new Date(),
    batchSize: number = RETENTION_BATCH_SIZE,
  ): Promise<number> {
    const days = this.config.get('EVENT_RETENTION_DAYS', { infer: true });
    const cutoff = new Date(now.getTime() - days * DAY_MS);
    const noPendingDelivery = {
      deliveries: { none: { status: DeliveryStatus.PENDING } },
    };

    let deleted = 0;
    for (;;) {
      // One transaction per batch. The SELECT ... FOR UPDATE locks the batch's
      // event rows, and Postgres makes a replay's INSERT (which takes a
      // FOR KEY SHARE lock on its event) conflict with that lock:
      //  - replay first: the SELECT waits for it to commit, and the DELETE below
      //    (a new statement, so a fresh snapshot) sees its PENDING delivery and
      //    skips the event;
      //  - purge first: the replay's INSERT waits, then fails its foreign key
      //    (the event is gone), which createReplays() turns into a 404.
      // Without the lock, a still-uncommitted replay is invisible to the guard,
      // and the cascade would delete it as soon as it commits.
      const { batchSize: selected, count } = await this.prisma.$transaction(
        async (tx) => {
          // Oldest first, so a run that is interrupted has still made progress.
          const batch = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM events
            WHERE created_at < ${cutoff}
              AND NOT EXISTS (
                SELECT 1 FROM deliveries
                WHERE deliveries.event_id = events.id AND deliveries.status = 'PENDING')
            ORDER BY created_at ASC
            LIMIT ${batchSize}
            FOR UPDATE`;
          if (batch.length === 0) return { batchSize: 0, count: 0 };
          // The guard is repeated: a replay committed while the SELECT waited is only visible now.
          const { count } = await tx.event.deleteMany({
            where: { id: { in: batch.map((e) => e.id) }, ...noPendingDelivery },
          });
          return { batchSize: batch.length, count };
        },
        RETENTION_TX_OPTIONS,
      );
      if (selected === 0) break;
      deleted += count;
      if (selected < batchSize) break;
    }

    if (deleted > 0) {
      this.logger.log(
        { deleted, retentionDays: days },
        'deleted events past retention',
      );
    }
    return deleted;
  }
}
