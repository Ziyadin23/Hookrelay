import { getQueueToken } from '@nestjs/bullmq';
import { TestingModule } from '@nestjs/testing';
import type { Job, Queue } from 'bullmq';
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

  it('keeps an old event whose replay is still uncommitted when the purge runs', async () => {
    const old = await seedEvent(OLD, 'FAILED');

    // The replay's INSERT is in flight: not committed, so the purge cannot see it.
    const replay = await holdTransaction(prisma, (tx) =>
      tx.delivery.create({
        data: { eventId: old.eventId, endpointId, isReplay: true },
      }),
    );
    const purging = retention.purge();
    await waitForBlockedQuery(prisma); // the purge is now stuck behind the replay
    replay.commit();
    await replay.done;

    // The purge must wait for the replay and then notice it, not cascade-delete it.
    expect(await purging).toBe(0);
    expect(await prisma.event.count()).toBe(1);
    expect(
      await prisma.delivery.count({
        where: { eventId: old.eventId, isReplay: true, status: 'PENDING' },
      }),
    ).toBe(1);
  });

  it("finishes a batch that takes longer than Prisma's default 5s transaction timeout", async () => {
    const old = await seedEvent(OLD, 'FAILED');

    // Another transaction holds the event's row lock, so the purge's
    // SELECT ... FOR UPDATE (inside its transaction) blocks until we commit.
    const holder = await holdTransaction(
      prisma,
      (tx) =>
        tx.$queryRaw`SELECT id FROM events WHERE id = ${old.eventId} FOR UPDATE`,
    );
    const purging = retention.purge();
    // Settle the promise so a rejection while we wait is not "unhandled".
    const outcome = purging.then(
      (deleted) => ({ deleted }),
      (error: unknown) => ({ error }),
    );
    await waitForBlockedQuery(prisma);
    // Past Prisma's default timeout (5000 ms), which is counted from the start
    // of the purge transaction.
    await new Promise((resolve) => setTimeout(resolve, 5_500));
    holder.commit();
    await holder.done;

    expect(await outcome).toEqual({ deleted: 1 });
    expect(await prisma.event.count()).toBe(0);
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
