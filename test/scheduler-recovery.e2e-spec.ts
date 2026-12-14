import { getQueueToken } from '@nestjs/bullmq';
import { TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import {
  MaintenanceProcessor,
  RECONCILE_EVERY_MS,
} from '../src/delivery/maintenance.processor.js';
import { STUCK_AFTER_MS } from '../src/delivery/reconciler.js';
import {
  CLEANUP_EVERY_MS,
  RetentionProcessor,
} from '../src/delivery/retention.processor.js';
import {
  MAINTENANCE_QUEUE,
  RETENTION_QUEUE,
} from '../src/queue/queue.constants.js';
import { MockReceiver } from './helpers/mock-receiver.js';
import {
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { flushTestRedis } from './helpers/test-redis.js';
import { createTestWorker } from './helpers/test-worker.js';
import { waitFor } from './helpers/wait-for.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Redis loses its data while the worker keeps running (a restart without
 * persistence, a failover to a stale replica, FLUSHDB). BullMQ job schedulers
 * live only in Redis, so the reconcile and the retention schedules vanish with
 * everything else, and with the first goes the one thing that rebuilds the queue
 * (issue #40). The worker has to notice and re-create them by itself, without
 * being restarted.
 *
 * Both sides run for real (a worker process in-process, a real Redis); the test
 * only runs the worker's periodic check on demand instead of waiting for its timer.
 */
describe('Job schedulers after Redis loses its data', () => {
  let api: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  let maintenance: Queue;
  let retention: Queue;

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    api = await createTestApp();
    worker = await createTestWorker();
    maintenance = worker.get<Queue>(getQueueToken(MAINTENANCE_QUEUE));
    retention = worker.get<Queue>(getQueueToken(RETENTION_QUEUE));
    // A new schedule runs its first tick at once. Let that tick finish (and the next
    // one be armed) before a test wipes Redis, so no job is in flight during the wipe.
    await waitFor(() => firstTickDone(maintenance));
    await waitFor(() => firstTickDone(retention));
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    receiver.reset();
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await receiver.close();
    await flushTestRedis();
  });

  const firstTickDone = async (queue: Queue) =>
    (await queue.getActiveCount()) === 0 &&
    (await queue.getWaitingCount()) === 0 &&
    (await queue.getDelayedCount()) === 1;

  /** A delivery that is overdue and has no job, as if its job died with Redis. */
  const seedLostDelivery = async () => {
    const app = await createApplication(api);
    const endpoint = (
      await api
        .http()
        .post('/v1/endpoints')
        .set(appAuth(app.apiKey))
        .send({ url: `${receiver.url}/hook` })
        .expect(201)
    ).body as { id: string };
    const event = await api.prisma.event.create({
      data: { applicationId: app.id, eventType: 'order.paid', payload: {} },
    });
    return api.prisma.delivery.create({
      data: {
        eventId: event.id,
        endpointId: endpoint.id,
        nextAttemptAt: new Date(Date.now() - STUCK_AFTER_MS - 5_000),
      },
    });
  };

  it('brings the reconcile schedule back, and it delivers what lost its job', async () => {
    const lost = await seedLostDelivery();
    await flushTestRedis();
    expect(await maintenance.getJobScheduler('reconcile')).toBeUndefined();
    expect(receiver.requests).toHaveLength(0);

    // What the worker's timer does every minute. A run is skipped while another
    // is in flight, so keep asking until the schedule is there.
    const restored = await waitFor(async () => {
      await worker.get(MaintenanceProcessor).ensureSchedulers();
      return maintenance.getJobScheduler('reconcile');
    });
    expect(restored.every).toBe(RECONCILE_EVERY_MS);

    // The first tick of the new schedule runs at once and re-enqueues the delivery.
    await waitFor(
      async () => {
        const delivery = await api.prisma.delivery.findUniqueOrThrow({
          where: { id: lost.id },
        });
        return delivery.status === 'SUCCEEDED';
      },
      { timeoutMs: 10_000 },
    );
    expect(receiver.requests).toHaveLength(1);
  });

  it('brings the cleanup schedule back, and it purges old events again', async () => {
    const app = await createApplication(api);
    await api.prisma.event.create({
      data: {
        applicationId: app.id,
        eventType: 'order.paid',
        payload: {},
        createdAt: new Date(Date.now() - 31 * DAY_MS), // retention is 30 days
      },
    });
    await flushTestRedis();
    expect(await retention.getJobScheduler('cleanup')).toBeUndefined();

    const restored = await waitFor(async () => {
      await worker.get(RetentionProcessor).ensureSchedulers();
      return retention.getJobScheduler('cleanup');
    });
    expect(restored.every).toBe(CLEANUP_EVERY_MS);

    // The first run of the new schedule starts at once and deletes the old event.
    await waitFor(async () => (await api.prisma.event.count()) === 0);
  });
});
