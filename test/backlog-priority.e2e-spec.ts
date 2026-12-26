import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { DeliveryAttemptService } from '../src/delivery/delivery-attempt.service.js';
import { DeliveryProcessor } from '../src/delivery/delivery.processor.js';
import { DeliveryQueue } from '../src/queue/delivery-queue.js';
import { DELIVERY_QUEUE, deliveryJobId } from '../src/queue/queue.constants.js';
import { EndpointConcurrencyLimiter } from '../src/rate-limit/endpoint-concurrency-limiter.js';
import { configWith } from './helpers/config-override.js';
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

/**
 * A backlog goes last (ADR 0015): every job has a BullMQ priority level. New
 * work is at level 1, a bulk replay at 2, and a job goes one level down each
 * time it finds its endpoint full.
 *
 * The worker has one slot, so the order in which it takes jobs is the queue's
 * order. A job put back waits 15 to 60 s here: it only comes back when a test
 * promotes it.
 */
describe('A backlog goes last', () => {
  let api: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  let queue: Queue;
  /** Delivery ids, in the order the worker took their jobs. */
  const taken: string[] = [];

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    api = await createTestApp();
    worker = await createTestWorker((b) =>
      b.overrideProvider(ConfigService).useValue(
        configWith({
          WORKER_CONCURRENCY: '1',
          ENDPOINT_MAX_CONCURRENCY: '1',
          DELIVERY_TIMEOUT_MS: '60000',
        }),
      ),
    );
    queue = worker.get<Queue>(getQueueToken(DELIVERY_QUEUE));
    const attempts = worker.get(DeliveryAttemptService);
    const attempt = attempts.attempt.bind(attempts);
    attempts.attempt = (deliveryId, ...rest) => {
      taken.push(deliveryId);
      return attempt(deliveryId, ...rest);
    };
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    taken.length = 0;
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await receiver.close();
    await flushTestRedis();
  });

  const consumer = () => worker.get(DeliveryProcessor).worker;

  const tenant = async () => appAuth((await createApplication(api)).apiKey);

  const createEndpoint = async (auth: { Authorization: string }) =>
    (
      await api
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: receiver.url })
        .expect(201)
    ).body.id as string;

  /** An endpoint whose only slot is taken, so every job for it is turned away. */
  const createFullEndpoint = async (auth: { Authorization: string }) => {
    const id = await createEndpoint(auth);
    await worker.get(EndpointConcurrencyLimiter).tryAcquire(id, 1, 600_000);
    return id;
  };

  const sendEvent = async (auth: { Authorization: string }) =>
    (
      await api
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType: 'order.paid', payload: {} })
        .expect(202)
    ).body.id as string;

  /** Sends an event to a tenant with one endpoint; returns the delivery's id. */
  const sendDelivery = async (auth: { Authorization: string }) => {
    const eventId = await sendEvent(auth);
    const where = { eventId };
    return (await api.prisma.delivery.findFirstOrThrow({ where })).id;
  };

  /** Ends a put-back job's wait, as time passing would. */
  const promote = async (deliveryId: string) => {
    const id = deliveryJobId({ deliveryId, attemptNumber: 1 });
    await (await queue.getJob(id))!.promote();
  };

  /** Waits for the worker to have taken `takes` jobs and put `delayed` back. */
  const settled = (takes: number, delayed: number) =>
    waitFor(
      async () =>
        taken.length === takes && (await queue.getDelayedCount()) === delayed,
    );

  it("takes another application's new event before jobs that were turned away", async () => {
    const busy = await tenant();
    await createFullEndpoint(busy);
    const other = await tenant();
    await createEndpoint(other);
    const backlog = [
      await sendDelivery(busy),
      await sendDelivery(busy),
      await sendDelivery(busy),
    ];
    await settled(3, 3);

    // The backlog is due again, and ready before the new event even exists.
    await consumer().pause();
    for (const id of backlog) await promote(id);
    const fresh = await sendDelivery(other);
    taken.length = 0;
    await consumer().resume();

    await waitFor(async () => taken.length === 4);
    expect(taken).toEqual([fresh, ...backlog]);
  });

  it('takes a job turned away once before one turned away often', async () => {
    const busy = await tenant();
    await createFullEndpoint(busy);
    const often = await sendDelivery(busy);
    await settled(1, 1);
    for (const takes of [2, 3]) {
      await promote(often);
      await settled(takes, 1);
    }
    const once = await sendDelivery(busy);
    await settled(4, 2);

    await consumer().pause();
    await promote(often);
    await promote(once); // ready after the other one, and still taken first
    taken.length = 0;
    await consumer().resume();

    await waitFor(async () => taken.length === 2);
    expect(taken).toEqual([once, often]);
  });

  const levels = (jobs: { priority: number }[]) =>
    jobs.map((job) => job.priority);

  it("adds a new event's job at level 1, and a bulk replay's at level 2", async () => {
    await consumer().pause(); // the jobs stay where they are added
    try {
      const auth = await tenant();
      await sendEvent(auth); // no endpoint yet: missed
      await sendEvent(auth);
      const endpointId = await createEndpoint(auth);

      await api
        .http()
        .post(`/v1/endpoints/${endpointId}/replay`)
        .set(auth)
        .send({ since: '2020-01-01T00:00:00Z' })
        .expect(202);
      await sendEvent(auth);

      // In the order they would be taken.
      expect(levels(await queue.getPrioritized())).toEqual([1, 2, 2]);
    } finally {
      await consumer().resume();
    }
  });

  // Every job is added through here: a job without a level would wait in
  // BullMQ's plain list, which `changePriority` searches from end to end.
  it('adds no job without a level, a delayed one neither', async () => {
    await consumer().pause();
    try {
      await worker.get(DeliveryQueue).enqueue([
        { deliveryId: 'now', attemptNumber: 1 },
        { deliveryId: 'later', attemptNumber: 2, delayMs: 60_000 },
      ]);

      expect(levels(await queue.getJobs())).toEqual([1, 1]);
      expect(await queue.getWaiting()).toEqual([]);
    } finally {
      await queue.drain(true);
      await consumer().resume();
    }
  });
});
