import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { TestingModule } from '@nestjs/testing';
import { jest } from '@jest/globals';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { DeliveryProcessor } from '../src/delivery/delivery.processor.js';
import {
  DELIVERY_QUEUE,
  MAINTENANCE_QUEUE,
  RETENTION_QUEUE,
} from '../src/queue/queue.constants.js';
import { REDIS } from '../src/redis/redis.module.js';
import { configWith } from './helpers/config-override.js';
import { CuttableProxy } from './helpers/cuttable-proxy.js';
import { MockReceiver } from './helpers/mock-receiver.js';
import { holdTransaction, waitForBlockedQuery } from './helpers/pg-locks.js';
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
import { TEST_ENV } from './test-env.js';

const HOUR = 3_600_000;

const NOTHING_WAITING =
  'No retry is waiting: the latest delivery of this event to this endpoint has finished, or its next attempt is already due';

/** POST /v1/events/:id/endpoints/:endpointId/retry, with the real worker. */
describe('Retrying a waiting delivery now', () => {
  let api: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  /** The API's deliveries queue (the worker has its own). */
  let queue: Queue;
  let auth: { Authorization: string };

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    api = await createTestApp();
    // A wait of up to 1000 hours after the first failure, so that a delivery
    // waits until a test acts. Then 1 ms, then hours again.
    worker = await createTestWorker((b) =>
      b.overrideProvider(ConfigService).useValue(
        configWith({
          RETRY_SCHEDULE: '1000h,1ms,3000h',
          ENDPOINT_DISABLE_THRESHOLD: '1000',
        }),
      ),
    );
    queue = api.app.get<Queue>(getQueueToken(DELIVERY_QUEUE));
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    receiver.reset();
    auth = appAuth((await createApplication(api)).apiKey);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await receiver.close();
    await flushTestRedis();
  });

  const createEndpoint = async (
    body: Record<string, unknown> = {},
    headers = auth,
  ) =>
    (
      await api
        .http()
        .post('/v1/endpoints')
        .set(headers)
        .send({ url: `${receiver.url}/hook`, ...body })
        .expect(201)
    ).body as { id: string };

  const send = async () =>
    (
      await api
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType: 'order.paid', payload: {} })
        .expect(202)
    ).body as { id: string };

  const delivery = (eventId: string, endpointId: string) =>
    api.prisma.delivery.findFirstOrThrow({ where: { eventId, endpointId } });

  const retry = (eventId: string, endpointId: string, http = api.http) =>
    http()
      .post(`/v1/events/${eventId}/endpoints/${endpointId}/retry`)
      .set(auth);

  /** The job of the delivery's second attempt. */
  const secondJob = (deliveryId: string) => queue.getJob(`${deliveryId}_2`);

  /**
   * An event whose first attempt failed, so the second is hours away. The
   * receiver answers 200 from here on.
   */
  const waiting = async () => {
    receiver.respondWith({ status: 500 });
    const endpoint = await createEndpoint();
    const event = await send();
    // The worker records the attempt and only then queues the next one.
    await waitFor(async () => {
      const { id, attemptCount } = await delivery(event.id, endpoint.id);
      return (
        attemptCount === 1 &&
        (await (await secondJob(id))?.isDelayed()) === true
      );
    });
    receiver.respondWith({ status: 200 });
    const row = await delivery(event.id, endpoint.id);
    return { endpoint, event, row };
  };

  const succeeded = (eventId: string, endpointId: string) =>
    waitFor(
      async () => (await delivery(eventId, endpointId)).status === 'SUCCEEDED',
    );

  const attemptNumbers = async () =>
    (
      await api.prisma.deliveryAttempt.findMany({
        orderBy: { attemptNumber: 'asc' },
      })
    ).map((a) => a.attemptNumber);

  /** Stops the worker taking jobs for as long as `body` runs. */
  const withPausedWorker = async (body: () => Promise<void>) => {
    const consumer = worker.get(DeliveryProcessor).worker;
    await consumer.pause();
    try {
      await body();
    } finally {
      await consumer.resume();
    }
  };

  describe('the next attempt is brought forward', () => {
    it('is made at once, as the attempt it was going to be', async () => {
      const { endpoint, event, row } = await waiting();
      expect(row.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());

      const res = await retry(event.id, endpoint.id).expect(202);

      expect(res.body).toMatchObject({ id: row.id, endpointId: endpoint.id });
      expect(Object.keys(res.body).sort()).toEqual([
        'attemptCount',
        'completedAt',
        'createdAt',
        'endpointId',
        'id',
        'isReplay',
        'lastError',
        'nextAttemptAt',
        'status',
      ]);
      await succeeded(event.id, endpoint.id);
      expect(receiver.requests).toHaveLength(2);
      expect(await attemptNumbers()).toEqual([1, 2]);
      expect(await api.prisma.delivery.count()).toBe(1);
    });

    it('leaves the rest of the schedule: the next wait is the next step', async () => {
      const { endpoint, event } = await waiting();
      receiver.respondWith({ status: 500 });

      await retry(event.id, endpoint.id).expect(202);

      // The second attempt failed too. The wait after it is the second step,
      // 1 ms, so the third follows at once. (Had the schedule started over, it
      // would be hours away.)
      await waitFor(
        async () => (await delivery(event.id, endpoint.id)).attemptCount === 3,
      );
      expect(await attemptNumbers()).toEqual([1, 2, 3]);
      expect((await delivery(event.id, endpoint.id)).status).toBe('PENDING');
    });

    it('also overrides the wait the receiver asked for with Retry-After', async () => {
      const { endpoint, event } = await waiting();
      // The second step is 1 ms, so the wait that follows is all the receiver's.
      receiver.respondWith({
        status: 429,
        headers: { 'retry-after': '86400' },
      });
      await retry(event.id, endpoint.id).expect(202);
      await waitFor(
        async () => (await delivery(event.id, endpoint.id)).attemptCount === 2,
      );
      const { nextAttemptAt } = await delivery(event.id, endpoint.id);
      expect(nextAttemptAt!.getTime() - Date.now()).toBeGreaterThan(23 * HOUR);
      receiver.respondWith({ status: 200 });

      await retry(event.id, endpoint.id).expect(202);

      await succeeded(event.id, endpoint.id);
      expect(await attemptNumbers()).toEqual([1, 2, 3]);
    });

    it('is made even if Redis has lost the job', async () => {
      const { endpoint, event } = await waiting();
      await queue.drain(true);

      await retry(event.id, endpoint.id).expect(202);

      await succeeded(event.id, endpoint.id);
      expect(receiver.requests).toHaveLength(2);
    });

    it('is made when the worker queues that attempt just as we add it, and only once', async () => {
      const { endpoint, event, row } = await waiting();
      // As if the worker had recorded attempt 1 but not queued attempt 2 yet.
      await queue.drain(true);
      const addBulk = queue.addBulk.bind(queue);
      // Its job, with the delay, gets in just before ours.
      const add = jest.spyOn(queue, 'addBulk');
      add.mockImplementationOnce(async (jobs) => {
        await addBulk(
          jobs.map((job) => ({
            ...job,
            opts: { ...job.opts, delay: 500 * HOUR },
          })),
        );
        return addBulk(jobs);
      });

      await retry(event.id, endpoint.id).expect(202);
      await succeeded(event.id, endpoint.id);
      expect(add).toHaveBeenCalled();

      // And the other order: it gets in after ours has run. It runs later and
      // finds the attempt made.
      await queue.add(
        'attempt',
        { deliveryId: row.id, attemptNumber: 2 },
        { jobId: `${row.id}_2`, delay: 50 },
      );
      await waitFor(async () => (await secondJob(row.id)) === undefined);
      expect(receiver.requests).toHaveLength(2);
      expect(await attemptNumbers()).toEqual([1, 2]);
    });

    it('is made when the job stops being delayed while it is being promoted', async () => {
      const { endpoint, event } = await waiting();
      const getJob = queue.getJob.bind(queue);
      let promotedByAnother = false;
      jest.spyOn(queue, 'getJob').mockImplementationOnce(async (id) => {
        const job = await getJob(id);
        const isDelayed = job!.isDelayed.bind(job);
        // Something else promotes it right after we have looked.
        jest.spyOn(job!, 'isDelayed').mockImplementationOnce(async () => {
          const delayed = await isDelayed();
          await job!.promote();
          promotedByAnother = true;
          return delayed;
        });
        return job;
      });

      await retry(event.id, endpoint.id).expect(202);

      expect(promotedByAnother).toBe(true);
      await succeeded(event.id, endpoint.id);
      expect(receiver.requests).toHaveLength(2);
    });

    it('is the latest delivery of the event to that endpoint that counts', async () => {
      // The first delivery gives up, and the replay of it is waiting.
      receiver.respondWith({ status: 400 });
      const endpoint = await createEndpoint();
      const event = await send();
      await waitFor(
        async () => (await delivery(event.id, endpoint.id)).status === 'FAILED',
      );
      receiver.respondWith({ status: 500 });
      const replay = await api
        .http()
        .post(`/v1/events/${event.id}/endpoints/${endpoint.id}/replay`)
        .set(auth)
        .expect(202);
      await waitFor(
        async () =>
          (await (await secondJob(replay.body.id))?.isDelayed()) === true,
      );
      receiver.respondWith({ status: 200 });

      const res = await retry(event.id, endpoint.id).expect(202);

      expect(res.body.id).toBe(replay.body.id);
      await waitFor(
        async () =>
          (await api.prisma.delivery.count({
            where: { status: 'SUCCEEDED' },
          })) === 1,
      );
      expect(receiver.requests).toHaveLength(3);
    });

    it.each([
      [
        'the next attempt',
        { attemptCount: 2, nextAttemptAt: new Date(Date.now() + 900 * HOUR) },
      ],
      ['that it gave up', { status: 'FAILED' as const, nextAttemptAt: null }],
    ])(
      'does not overwrite %s, recorded while the job was being promoted',
      async (_label, recorded) => {
        const { endpoint, event, row } = await waiting();
        await withPausedWorker(async () => {
          // What the worker would write, not committed yet.
          const holder = await holdTransaction(api.prisma, (tx) =>
            tx.delivery.update({ where: { id: row.id }, data: recorded }),
          );
          const retrying = retry(event.id, endpoint.id).then((res) => res);
          try {
            await waitForBlockedQuery(api.prisma);
          } finally {
            holder.commit();
          }
          await holder.done;

          const res = await retrying;
          expect(res.status).toBe(202);
          expect(res.body).toMatchObject(JSON.parse(JSON.stringify(recorded)));
          expect(await delivery(event.id, endpoint.id)).toMatchObject(recorded);
        });
      },
    );

    it('is made once for two calls at the same moment', async () => {
      const { endpoint, event, row } = await waiting();
      const holder = await holdTransaction(
        api.prisma,
        (tx) =>
          tx.$queryRaw`SELECT id FROM deliveries WHERE id = ${row.id} FOR NO KEY UPDATE`,
      );
      const calls = Promise.all([
        retry(event.id, endpoint.id),
        retry(event.id, endpoint.id),
      ]);
      try {
        // Both calls, and the worker recording the attempt, wait for the row.
        await waitForBlockedQuery(api.prisma, 3);
      } finally {
        holder.commit();
      }
      await holder.done;

      expect((await calls).map((res) => res.status)).toEqual([202, 202]);
      await succeeded(event.id, endpoint.id);
      await waitFor(async () => (await secondJob(row.id)) === undefined);
      expect(receiver.requests).toHaveLength(2);
      expect(await attemptNumbers()).toEqual([1, 2]);
    });
  });

  describe('refusals', () => {
    it('answers 409 on a second call: the attempt is due by then', async () => {
      const { endpoint, event } = await waiting();
      await withPausedWorker(async () => {
        await retry(event.id, endpoint.id).expect(202);

        const res = await retry(event.id, endpoint.id).expect(409);

        expect(res.body.message).toBe(NOTHING_WAITING);
      });
    });

    it('answers 409 when the next attempt is already due, and leaves the job asleep', async () => {
      const { endpoint, event, row } = await waiting();
      // How it looks while the job sleeps until a rate-limit or concurrency
      // slot: the job is delayed, the row's time has passed.
      await api.prisma.delivery.update({
        where: { id: row.id },
        data: { nextAttemptAt: new Date(Date.now() - 1000) },
      });

      const res = await retry(event.id, endpoint.id).expect(409);

      expect(res.body.message).toBe(NOTHING_WAITING);
      expect(await (await secondJob(row.id))!.isDelayed()).toBe(true);
    });

    it('answers 409 when the delivery has finished, or there is none', async () => {
      const delivered = await createEndpoint();
      const gaveUp = await createEndpoint({ url: `${receiver.url}/refuses` });
      const unsubscribed = await createEndpoint({
        eventTypes: ['nothing.sent'],
      });
      receiver.respondWith(({ path }) => ({
        status: path === '/refuses' ? 400 : 200,
      }));
      const event = await send();
      await waitFor(
        async () =>
          (await api.prisma.delivery.count({
            where: { status: 'PENDING' },
          })) === 0,
      );

      for (const endpoint of [delivered, gaveUp, unsubscribed]) {
        const res = await retry(event.id, endpoint.id).expect(409);
        expect(res.body.message).toBe(NOTHING_WAITING);
      }
    });

    it('answers 409 for an endpoint with nothing waiting, while another retry waits', async () => {
      const { event, row } = await waiting();
      // Created after the event, so it has no delivery of it.
      const other = await createEndpoint();

      const res = await retry(event.id, other.id).expect(409);

      expect(res.body.message).toBe(NOTHING_WAITING);
      expect(await (await secondJob(row.id))!.isDelayed()).toBe(true);
    });

    it('answers 409 for a disabled endpoint, and leaves the retry waiting', async () => {
      const { endpoint, event, row } = await waiting();
      await api
        .http()
        .patch(`/v1/endpoints/${endpoint.id}`)
        .set(auth)
        .send({ enabled: false })
        .expect(200);

      const res = await retry(event.id, endpoint.id).expect(409);

      expect(res.body.message).toBe('Endpoint is disabled; re-enable it first');
      expect(await (await secondJob(row.id))!.isDelayed()).toBe(true);
    });

    it("answers 404 for an event or endpoint that isn't this application's", async () => {
      const { endpoint, event, row } = await waiting();
      const other = appAuth((await createApplication(api, 'Other')).apiKey);
      const theirs = await createEndpoint({}, other);

      await retry(event.id, endpoint.id).set(other).expect(404);
      for (const [eventId, endpointId] of [
        [event.id, theirs.id],
        [event.id, 'no-such-endpoint'],
        ['no-such-event', endpoint.id],
      ]) {
        await retry(eventId, endpointId).expect(404);
      }
      expect(await (await secondJob(row.id))!.isDelayed()).toBe(true);
    });
  });

  describe('when Redis does not help', () => {
    it('answers 503 and changes nothing when the connection is lost', async () => {
      const { endpoint, event, row } = await waiting();
      // The real queue client, through a proxy that can be cut.
      const proxy = await CuttableProxy.start(TEST_ENV.REDIS_URL);
      const down = await createTestApp((b) =>
        b
          .overrideProvider(ConfigService)
          .useValue(configWith({ REDIS_URL: proxy.url }))
          // The health check's client would keep reconnecting.
          .overrideProvider(REDIS)
          .useValue({
            quit: () => Promise.resolve('OK'),
            disconnect: () => undefined,
          }),
      );
      const clients = await Promise.all(
        [DELIVERY_QUEUE, MAINTENANCE_QUEUE, RETENTION_QUEUE].map(
          async (name) => {
            const q = down.app.get<Queue>(getQueueToken(name));
            await q.waitUntilReady();
            return (await q.getBackend().connection.client) as unknown as Redis;
          },
        ),
      );
      try {
        await proxy.cut();
        await waitFor(async () => clients[0].status !== 'ready');

        await retry(event.id, endpoint.id, down.http).expect(503);

        expect(await delivery(event.id, endpoint.id)).toEqual(row);
        expect(await (await secondJob(row.id))!.isDelayed()).toBe(true);
      } finally {
        // Closed while connected, or ioredis leaves a retry timer running.
        await proxy.restore();
        await waitFor(async () => clients.every((c) => c.status === 'ready'));
        await down.app.close();
        await proxy.cut();
      }
    });

    it('answers 503 and changes nothing when the promotion itself fails', async () => {
      const { endpoint, event, row } = await waiting();
      const getJob = queue.getJob.bind(queue);
      jest.spyOn(queue, 'getJob').mockImplementationOnce(async (id) => {
        const job = await getJob(id);
        jest
          .spyOn(job!, 'promote')
          .mockRejectedValueOnce(new Error('Connection is closed.'));
        return job;
      });

      await retry(event.id, endpoint.id).expect(503);

      expect(await delivery(event.id, endpoint.id)).toEqual(row);
      expect(await (await secondJob(row.id))!.isDelayed()).toBe(true);
    });

    it('answers 503 and changes nothing when Redis is connected but silent', async () => {
      const { endpoint, event, row } = await waiting();
      const silent = await createTestApp((b) =>
        b.overrideProvider(getQueueToken(DELIVERY_QUEUE)).useValue({
          addBulk: () => new Promise(() => undefined),
          close: () => Promise.resolve(),
        }),
      );
      try {
        await retry(event.id, endpoint.id, silent.http).expect(503);

        expect(await delivery(event.id, endpoint.id)).toEqual(row);
      } finally {
        await silent.app.close();
      }
    });
  });

  it('lists its answers in the OpenAPI document', async () => {
    const { body } = await api.http().get('/docs-json').expect(200);

    const path = '/v1/events/{id}/endpoints/{endpointId}/retry';
    expect(Object.keys(body.paths[path].post.responses).sort()).toEqual([
      '202',
      '401',
      '404',
      '409',
      '503',
    ]);
  });
});
