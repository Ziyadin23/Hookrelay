import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EnvironmentVariables } from '../config/env.validation.js';
import { DeliveryStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isDbTimeoutError } from './db-timeout.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Events deleted per batch (one transaction). Small for two reasons: the batch
 * locks each of its event rows until it commits, and a replay of any of them has
 * to wait for that; and deleting an event cascades to its deliveries and
 * attempts, so a big batch is a long DELETE. 100 events keep both short.
 */
export const RETENTION_BATCH_SIZE = 100;

/**
 * The limits Postgres itself enforces inside every batch transaction. They are
 * set with SET LOCAL, so they end with the transaction and never leak to other
 * users of the pooled connection.
 *  - lockTimeoutMs: how long a statement may WAIT for a row lock. The batch's
 *    SELECT skips locked event rows instead of waiting for them, so this bounds
 *    the cascading DELETE, which can still wait for a locked delivery or attempt
 *    row. The batch holds its event locks meanwhile, and a replay of one of those
 *    events queues behind them, so keep it short: the purge backs out instead of
 *    making replays wait.
 *  - statementTimeoutMs: how long one statement may take in total, waiting
 *    included. Normal batches finish in well under a second, so this is a
 *    generous bound for a pathological one (e.g. many deliveries per event).
 *
 * When a limit is hit, Postgres cancels the statement itself: the batch rolls
 * back and its locks are released. Prisma's own transaction timeout can't do
 * that. It is only a client-side timer and doesn't cancel the statement already
 * running in Postgres (a statement waiting for a lock goes on waiting long after
 * it), so the locks stay held until that statement ends by itself, and only then
 * does Prisma fail the transaction.
 */
export interface RetentionLimits {
  lockTimeoutMs: number;
  statementTimeoutMs: number;
}
export const RETENTION_LIMITS: RetentionLimits = {
  lockTimeoutMs: 1_000,
  statementTimeoutMs: 15_000,
};

/**
 * Options for the per-batch interactive transaction. Prisma's defaults
 * (timeout 5s, maxWait 2s) are too tight here: a slow but healthy batch would be
 * rolled back, and the next run would pick the same oldest rows and fail again.
 *  - timeout: only a client-side backstop (see RetentionLimits). A batch has two
 *    long statements, the SELECT and the DELETE, and Postgres cancels each after
 *    statementTimeoutMs, so allow both plus 5s of slack for round trips. That
 *    keeps it from ever firing before the server-side limits do.
 *  - maxWait: how long to wait for a pooled connection before the transaction
 *    starts. The worker's delivery jobs share the pool, so allow a busy spell
 *    (10s) rather than failing the whole purge run on a brief spike.
 */
const retentionTxOptions = (limits: RetentionLimits) => ({
  timeout: 2 * limits.statementTimeoutMs + 5_000,
  maxWait: 10_000,
});

/**
 * What one batch did. A database timeout is a result and not an exception, so
 * `purge` can decide what to do about it.
 */
type BatchOutcome =
  | { timedOut: false; selected: number; deleted: number }
  | { timedOut: true; eventIds: string[] };

/**
 * Deletes events older than EVENT_RETENTION_DAYS; without it `events`,
 * `deliveries` and `delivery_attempts` grow forever. Foreign keys cascade, so
 * deleting an event also deletes its deliveries and their attempts.
 *
 * An event that still has a PENDING delivery is kept however old it is (e.g.
 * it was just replayed): deleting it would silently cancel that delivery.
 * It becomes deletable on a later run, once the delivery has finished. An event
 * that is locked at the moment the purge looks (e.g. a replay is being inserted)
 * is skipped the same way and left for the next run.
 */
@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvironmentVariables, true>,
  ) {}

  /**
   * Returns how many events were deleted. `batchSize` and `limits` are
   * parameters for tests.
   *
   * A batch that Postgres cancels on a timeout is retried with half the size
   * (down to 1), and the smaller size is kept for the rest of the run: retrying
   * the same big batch would hit the same wall every time and retention would
   * never advance. If even a single event times out, the run stops (returning
   * what it deleted so far) and the next hourly tick tries again.
   *
   * Accepted limitation: if ONE event's cascade alone takes longer than
   * statementTimeoutMs, every run stops at that event, and since events go
   * oldest first, nothing newer is purged either. An event has a handful of
   * deliveries and attempts, so that would take millions of rows; the warning
   * (with the event id) is enough to find such an event.
   */
  async purge(
    now: Date = new Date(),
    batchSize: number = RETENTION_BATCH_SIZE,
    limits: RetentionLimits = RETENTION_LIMITS,
  ): Promise<number> {
    const days = this.config.get('EVENT_RETENTION_DAYS', { infer: true });
    const cutoff = new Date(now.getTime() - days * DAY_MS);

    let deleted = 0;
    let size = batchSize;
    for (;;) {
      const batch = await this.purgeBatch(cutoff, size, limits);
      if (batch.timedOut) {
        if (size === 1) {
          this.logger.warn(
            // No event id if it was the SELECT that timed out, before it found one.
            { eventId: batch.eventIds[0], deleted, retentionDays: days },
            'a purge batch of one event hit a database timeout; stopping this run, the next tick retries',
          );
          break;
        }
        const nextBatchSize = Math.floor(size / 2);
        this.logger.warn(
          { batchSize: size, nextBatchSize },
          'purge batch hit a database timeout; retrying with a smaller batch',
        );
        size = nextBatchSize;
        continue;
      }
      deleted += batch.deleted;
      if (batch.selected < size) break;
    }

    if (deleted > 0) {
      this.logger.log(
        { deleted, retentionDays: days },
        'deleted events past retention',
      );
    }
    return deleted;
  }

  /** One batch in one transaction. */
  private async purgeBatch(
    cutoff: Date,
    size: number,
    limits: RetentionLimits,
  ): Promise<BatchOutcome> {
    const noPendingDelivery = {
      deliveries: { none: { status: DeliveryStatus.PENDING } },
    };
    let eventIds: string[] = []; // for the log, if Postgres cancels this batch
    // One transaction per batch. The SELECT locks the batch's event rows with
    // FOR UPDATE SKIP LOCKED. A replay's INSERT takes a FOR KEY SHARE lock on its
    // event (the foreign key needs it), and that conflicts with FOR UPDATE, so
    // for any one event the locks decide who goes first:
    //  - replay first: the event is locked (or, once the replay has committed,
    //    it has a PENDING delivery), so the SELECT skips it. The purge does not
    //    wait for the replay: the event is simply left for the next hourly run;
    //  - purge first: the replay's INSERT waits for this one small batch, then
    //    finds the event deleted and fails its foreign key, which
    //    createReplays() turns into a 404.
    // The replay of everything an endpoint missed (replay-missed.service.ts)
    // skips the events this batch holds instead of waiting for them.
    // Skipping is fine because an event that is locked right now is in use, so
    // it is not a deletion candidate this run anyway. And the purge is
    // background work: it must never queue behind foreground work, and one
    // locked old event must not stall the whole run.
    // Without the lock, a still-uncommitted replay is invisible to the guard,
    // and the cascade would delete it as soon as it commits.
    try {
      return await this.prisma.$transaction(
        async (tx): Promise<BatchOutcome> => {
          // set_config(..., true) is SET LOCAL with bind parameters: it lasts
          // until this transaction ends.
          await tx.$executeRaw`SELECT
            set_config('lock_timeout', ${String(limits.lockTimeoutMs)}, true),
            set_config('statement_timeout', ${String(limits.statementTimeoutMs)}, true)`;
          // Oldest first, so a run that is interrupted has still made progress.
          const batch = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM events
            WHERE created_at < ${cutoff}
              AND NOT EXISTS (
                SELECT 1 FROM deliveries
                WHERE deliveries.event_id = events.id AND deliveries.status = 'PENDING')
            ORDER BY created_at ASC
            LIMIT ${size}
            FOR UPDATE SKIP LOCKED`;
          eventIds = batch.map((event) => event.id);
          if (eventIds.length === 0) {
            return { timedOut: false, selected: 0, deleted: 0 };
          }
          // The guard is repeated: a replay can commit after the SELECT took its
          // snapshot but before it locked the event, and only this statement (a
          // new snapshot) sees its PENDING delivery.
          const { count } = await tx.event.deleteMany({
            where: { id: { in: eventIds }, ...noPendingDelivery },
          });
          return { timedOut: false, selected: eventIds.length, deleted: count };
        },
        retentionTxOptions(limits),
      );
    } catch (error) {
      if (isDbTimeoutError(error)) return { timedOut: true, eventIds };
      throw error;
    }
  }
}
