import { getQueueToken } from '@nestjs/bullmq';
import { TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { jest } from '@jest/globals';
import { isForeignKeyViolation } from '../src/common/prisma-errors.js';
import { RetentionProcessor } from '../src/delivery/retention.processor.js';
import { RetentionService } from '../src/delivery/retention.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RETENTION_QUEUE } from '../src/queue/queue.constants.js';
import { resetDatabase } from './helpers/test-app.js';
import { flushTestRedis } from './helpers/test-redis.js';
import { holdTransaction, waitForBlockedQuery } from './helpers/pg-locks.js';
import { createTestWorker } from './helpers/test-worker.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** EVENT_RETENTION_DAYS is not set in test/test-env.ts, so the default (30) applies. */
const OLD = new Date(Date.now() - 31 * DAY_MS);
const RECENT = new Date(Date.now() - 1 * DAY_MS);

describe('Retention', () => {
  let worker: TestingModule;
  let prisma: PrismaService;
  let retention: RetentionService;
  let applicationId: string;
  let endpointId: string;

  beforeAll(async () => {
    await flushTestRedis();
    worker = await createTestWorker();
    prisma = worker.get(PrismaService);
    retention = worker.get(RetentionService);
  });
  beforeEach(async () => {
    await resetDatabase(prisma, worker);
    const app = await prisma.application.create({
      data: { name: 'Retention app', apiKeyHash: 'hash', apiKeyPrefix: 'hr_x' },
    });
    applicationId = app.id;
    endpointId = (
      await prisma.endpoint.create({
        data: {
          applicationId,
          url: 'http://127.0.0.1:1/hook',
          secret: 'whsec_test',
        },
      })
    ).id;
  });
  afterAll(async () => {
    await worker.close();
    await flushTestRedis();
  });

  // The purge reports its database timeouts as structured warnings; the spy
  // calls through (the Nest testing logger prints nothing but errors).
  const spyOnLoggerWarn = () => jest.spyOn(Logger.prototype, 'warn');
  let warn: ReturnType<typeof spyOnLoggerWarn>;
  beforeEach(() => {
    warn = spyOnLoggerWarn();
  });
  afterEach(() => {
    warn.mockRestore();
  });
  /**
   * What the purge logged with `logger.warn({ ...context }, message)`, in order.
   * The spy sees every Nest logger in the process, so keep only the purge's own.
   */
  const purgeWarnings = () =>
    warn.mock.calls
      .map(([context, message]) => ({
        context: context as Record<string, unknown>,
        message: String(message),
      }))
      .filter(({ message }) => message.includes('purge batch'));

  /**
   * Runs `body` while deleting a delivery (all of them, or only `only`) takes
   * `seconds`: a trigger sleeps inside Postgres. An event's cascade then takes
   * time in proportion to its deliveries, and the delay is exact, so nothing races.
   */
  const withSlowDeliveryDelete = async (
    { seconds, only }: { seconds: number; only?: string },
    body: () => Promise<void>,
  ) => {
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION slow_delivery_delete() RETURNS trigger AS $$
      BEGIN PERFORM pg_sleep(${seconds}); RETURN OLD; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE TRIGGER slow_delivery_delete BEFORE DELETE ON deliveries
      FOR EACH ROW ${only ? `WHEN (OLD.id = '${only}')` : ''}
      EXECUTE FUNCTION slow_delivery_delete()`);
    try {
      await body();
    } finally {
      await prisma.$executeRawUnsafe(
        'DROP TRIGGER IF EXISTS slow_delivery_delete ON deliveries',
      );
      await prisma.$executeRawUnsafe(
        'DROP FUNCTION IF EXISTS slow_delivery_delete()',
      );
    }
  };

  /** An event created at `createdAt`, with one delivery (and, if finished, one attempt). */
  const seedEvent = async (
    createdAt: Date,
    status: 'PENDING' | 'SUCCEEDED' | 'FAILED',
  ) => {
    const event = await prisma.event.create({
      data: { applicationId, eventType: 'order.paid', payload: {}, createdAt },
    });
    const delivery = await prisma.delivery.create({
      data: {
        eventId: event.id,
        endpointId,
        status,
        createdAt,
        attemptCount: status === 'PENDING' ? 0 : 1,
        ...(status !== 'PENDING' && {
          attempts: {
            create: {
              attemptNumber: 1,
              outcome: status === 'SUCCEEDED' ? 'SUCCESS' : 'PERMANENT_FAILURE',
              responseTimeMs: 5,
            },
          },
        }),
      },
    });
    return { eventId: event.id, deliveryId: delivery.id };
  };

  /** Ids of the events left, oldest first. */
  const remainingEventIds = async () =>
    (
      await prisma.event.findMany({
        select: { id: true },
        orderBy: { createdAt: 'asc' },
      })
    ).map((event) => event.id);

  /** How many PENDING replay deliveries the event has. */
  const pendingReplays = (eventId: string) =>
    prisma.delivery.count({
      where: { eventId, isReplay: true, status: 'PENDING' },
    });

  /**
   * Starts a replay's INSERT (a new PENDING delivery of the event) and returns
   * its promise. Prisma queries are lazy: the async wrapper is what starts it.
   */
  const startReplay = (eventId: string) =>
    (async () =>
      prisma.delivery.create({
        data: { eventId, endpointId, isReplay: true },
      }))();

  it('deletes an old event with its deliveries and attempts, and keeps the rest', async () => {
    const old = await seedEvent(OLD, 'SUCCEEDED');
    const oldFailed = await seedEvent(OLD, 'FAILED');
    const recent = await seedEvent(RECENT, 'SUCCEEDED');
    const oldButPending = await seedEvent(OLD, 'PENDING');

    const deleted = await retention.purge();

    expect(deleted).toBe(2);
    const events = await prisma.event.findMany({ select: { id: true } });
    expect(events.map((e) => e.id).sort()).toEqual(
      [recent.eventId, oldButPending.eventId].sort(),
    );
    // The cascades took the old events' deliveries and attempts with them.
    const deliveries = await prisma.delivery.findMany({
      select: { id: true },
    });
    expect(deliveries.map((d) => d.id).sort()).toEqual(
      [recent.deliveryId, oldButPending.deliveryId].sort(),
    );
    expect(
      await prisma.deliveryAttempt.count({
        where: { deliveryId: { in: [old.deliveryId, oldFailed.deliveryId] } },
      }),
    ).toBe(0);
    expect(await prisma.deliveryAttempt.count()).toBe(1); // the recent one's
  });

  it('deletes an old event once its PENDING delivery has finished', async () => {
    const old = await seedEvent(OLD, 'PENDING');
    expect(await retention.purge()).toBe(0);

    await prisma.delivery.update({
      where: { id: old.deliveryId },
      data: { status: 'FAILED' },
    });
    expect(await retention.purge()).toBe(1);
    expect(await prisma.event.count()).toBe(0);
  });

  it('works through more old events than fit in one batch', async () => {
    await prisma.event.createMany({
      data: Array.from({ length: 7 }, () => ({
        applicationId,
        eventType: 'order.paid',
        payload: {},
        createdAt: OLD,
      })),
    });
    const kept = await seedEvent(RECENT, 'SUCCEEDED');

    expect(await retention.purge(new Date(), 3)).toBe(7);
    expect((await prisma.event.findMany()).map((e) => e.id)).toEqual([
      kept.eventId,
    ]);
  });

  it('skips an old event whose replay is still uncommitted: the replay survives and the purge never waits for it', async () => {
    const old = await seedEvent(OLD, 'FAILED');

    // The replay's INSERT is in flight: not committed, so the purge can't see the
    // new PENDING delivery, but the INSERT holds a FOR KEY SHARE lock on the event.
    const replay = await holdTransaction(prisma, (tx) =>
      tx.delivery.create({
        data: { eventId: old.eventId, endpointId, isReplay: true },
      }),
    );

    // The event is locked right now, so the purge leaves it alone instead of
    // waiting for the replay. It finishes while the replay is still open (that
    // only commits below), and without running into a timeout.
    expect(await retention.purge()).toBe(0);
    expect(purgeWarnings()).toEqual([]);

    replay.commit();
    await replay.done;
    expect(await prisma.event.count()).toBe(1);
    expect(await pendingReplays(old.eventId)).toBe(1);
    // Later runs keep it too: the replay is PENDING now.
    expect(await retention.purge()).toBe(0);
    expect(await prisma.event.count()).toBe(1);
  });

  it('does not stall on an event that is locked right now: it purges the others and takes that one in a later run', async () => {
    // The locked event is the oldest, so a purge that waited for it would be
    // stuck at the head of the line.
    const locked = await seedEvent(new Date(OLD.getTime() + 1_000), 'FAILED');
    await seedEvent(new Date(OLD.getTime() + 2_000), 'FAILED');
    await seedEvent(new Date(OLD.getTime() + 3_000), 'SUCCEEDED');
    const holder = await holdTransaction(
      prisma,
      (tx) =>
        tx.$queryRaw`SELECT id FROM events WHERE id = ${locked.eventId} FOR UPDATE`,
    );

    expect(await retention.purge()).toBe(2); // done, with the holder still open
    expect(await remainingEventIds()).toEqual([locked.eventId]);
    expect(purgeWarnings()).toEqual([]);

    holder.commit();
    await holder.done;
    expect(await retention.purge()).toBe(1);
    expect(await prisma.event.count()).toBe(0);
  });

  it('makes a replay that arrives mid-purge wait for the batch, then fail its foreign key because the event is gone', async () => {
    const old = await seedEvent(OLD, 'FAILED');

    // A lock on the event's delivery stops the purge's cascading DELETE, after
    // the purge has locked the event.
    const holder = await holdTransaction(
      prisma,
      (tx) =>
        tx.$queryRaw`SELECT id FROM deliveries WHERE id = ${old.deliveryId} FOR UPDATE`,
    );
    const purging = retention.purge(new Date(), undefined, {
      lockTimeoutMs: 30_000,
      statementTimeoutMs: 30_000,
    });
    await waitForBlockedQuery(prisma); // the purge holds the event lock and waits

    // The replay's INSERT needs FOR KEY SHARE on the event, so it queues behind
    // the purge.
    const replaying = startReplay(old.eventId).then(
      () => undefined,
      (error: unknown) => error,
    );
    await waitForBlockedQuery(prisma, 2);
    holder.commit();
    await holder.done;

    expect(await purging).toBe(1);
    // This is the error createReplays() turns into a 404 (reliability.e2e-spec.ts
    // checks the HTTP side).
    expect(
      isForeignKeyViolation(await replaying, 'deliveries_event_id_fkey'),
    ).toBe(true);
    expect(await prisma.event.count()).toBe(0);
    expect(await prisma.delivery.count()).toBe(0);
  });

  it("finishes a batch that takes longer than Prisma's default 5s transaction timeout", async () => {
    await seedEvent(OLD, 'FAILED');

    // The cascade takes 5.5 s: past Prisma's default timeout (5000 ms, counted from
    // the start of the purge transaction), but well inside the statement limit.
    await withSlowDeliveryDelete({ seconds: 5.5 }, async () => {
      const deleted = await retention.purge(new Date(), undefined, {
        lockTimeoutMs: 1_000,
        statementTimeoutMs: 30_000,
      });
      expect(deleted).toBe(1);
    });
    expect(await prisma.event.count()).toBe(0);
  });

  it('backs out of a DELETE stuck on a locked row after lock_timeout, so the event lock is freed and a replay is not kept waiting', async () => {
    const old = await seedEvent(OLD, 'FAILED');

    // A lock on the event's delivery stops the purge's cascading DELETE, after
    // the purge has locked the event.
    const holder = await holdTransaction(
      prisma,
      (tx) =>
        tx.$queryRaw`SELECT id FROM deliveries WHERE id = ${old.deliveryId} FOR UPDATE`,
    );
    const purging = retention.purge(new Date(), undefined, {
      lockTimeoutMs: 1_000,
      statementTimeoutMs: 30_000,
    });
    await waitForBlockedQuery(prisma); // the purge holds the event lock and waits

    // The replay's INSERT needs FOR KEY SHARE on the event, so it queues behind
    // the purge.
    const replaying = startReplay(old.eventId);
    await waitForBlockedQuery(prisma, 2);

    // Postgres cancels the purge's DELETE after lock_timeout and releases the
    // event lock, so the replay finishes while the holder is STILL open. Without
    // the timeout it would wait for the holder, which only commits below.
    await replaying;
    expect(await purging).toBe(0); // gave way: the next hourly tick tries again
    holder.commit();
    await holder.done;

    expect(await prisma.event.count()).toBe(1);
    expect(await pendingReplays(old.eventId)).toBe(1);
  });

  it('retries a batch that hits statement_timeout at half the size, until it fits', async () => {
    for (let i = 0; i < 8; i++) await seedEvent(OLD, 'FAILED');

    // Deleting a delivery takes 0.2 s, so a batch of 8 events needs at least 1.6 s
    // and one of 4 at least 0.8 s: both run into the 0.75 s limit. A batch of 2
    // needs 0.4 s and fits. Postgres sleeps at least as long as asked, so the two
    // big batches cannot sneak under the limit, however fast the machine is.
    await withSlowDeliveryDelete({ seconds: 0.2 }, async () => {
      const deleted = await retention.purge(new Date(), 8, {
        lockTimeoutMs: 1_000,
        statementTimeoutMs: 750,
      });

      expect(deleted).toBe(8);
      expect(await prisma.event.count()).toBe(0);
      expect(
        purgeWarnings().map(({ context }) => [
          context.batchSize,
          context.nextBatchSize,
        ]),
      ).toEqual([
        [8, 4],
        [4, 2],
      ]);
    });
  });

  it('purges the events before one that is too slow to delete, then stops the run and says which one', async () => {
    await seedEvent(new Date(OLD.getTime() + 1_000), 'FAILED');
    const stuck = await seedEvent(new Date(OLD.getTime() + 2_000), 'FAILED');
    const after = await seedEvent(new Date(OLD.getTime() + 3_000), 'FAILED');

    // Only the stuck event's delivery is slow to delete: 0.6 s, over the 0.3 s limit.
    await withSlowDeliveryDelete(
      { seconds: 0.6, only: stuck.deliveryId },
      async () => {
        const deleted = await retention.purge(new Date(), 4, {
          lockTimeoutMs: 1_000,
          statementTimeoutMs: 300,
        });

        // The batches of 3 and of 2 contain the stuck event and are cancelled. At
        // size 1 the event before it goes through, then the stuck one times out
        // alone and the run stops without throwing: the next hourly tick tries again.
        expect(deleted).toBe(1);
        expect(await remainingEventIds()).toEqual([
          stuck.eventId,
          after.eventId,
        ]);
        expect(purgeWarnings().at(-1)?.context).toMatchObject({
          eventId: stuck.eventId,
        });
      },
    );
  });

  it('runs when the retention queue delivers a "cleanup" job', async () => {
    await seedEvent(OLD, 'SUCCEEDED');
    const processor = worker.get(RetentionProcessor);

    expect(await processor.process({ name: 'cleanup' } as Job)).toBe(1);
    expect(await prisma.event.count()).toBe(0);
  });

  it('registers an hourly cleanup scheduler on the retention queue', async () => {
    const queue = worker.get<Queue>(getQueueToken(RETENTION_QUEUE));
    const schedulers = await queue.getJobSchedulers();
    const cleanup = schedulers.find((s) => s.key === 'cleanup');
    expect(cleanup?.every).toBe(60 * 60 * 1000);
  });
});
