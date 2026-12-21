import { jest } from '@jest/globals';
import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { TestingModule } from '@nestjs/testing';
import type { Job, Queue } from 'bullmq';
import { DeliveryAttemptService } from '../src/delivery/delivery-attempt.service.js';
import { DeliveryProcessor } from '../src/delivery/delivery.processor.js';
import { MaintenanceProcessor } from '../src/delivery/maintenance.processor.js';
import { RetentionProcessor } from '../src/delivery/retention.processor.js';
import { DELIVERY_QUEUE } from '../src/queue/queue.constants.js';
import { TokenBucket } from '../src/rate-limit/token-bucket.js';
import { verifyWebhook } from '../src/signing/signature.js';
import { MockReceiver, unusedPortUrl } from './helpers/mock-receiver.js';
import {
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { holdTransaction, waitForBlockedQuery } from './helpers/pg-locks.js';
import { flushTestRedis } from './helpers/test-redis.js';
import { createTestWorker } from './helpers/test-worker.js';
import { waitFor } from './helpers/wait-for.js';

/**
 * Test settings (test/test-env.ts): RETRY_SCHEDULE=50ms,100ms,150ms, so 4 attempts
 * in total; ENDPOINT_DISABLE_THRESHOLD=3; DELIVERY_TIMEOUT_MS=1000.
 */
const MAX_ATTEMPTS = 4;

describe('Reliability', () => {
  let api: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  let auth: { Authorization: string };

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    api = await createTestApp();
    worker = await createTestWorker();
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    receiver.reset();
    auth = appAuth((await createApplication(api)).apiKey);
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await receiver.close();
    await flushTestRedis();
  });

  const createEndpoint = async (body: Record<string, unknown> = {}) =>
    (
      await api
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: `${receiver.url}/hook`, ...body })
        .expect(201)
    ).body as { id: string; secret: string };

  const sendEvent = async (payload: object = { n: 1 }) =>
    (
      await api
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType: 'order.paid', payload })
        .expect(202)
    ).body as { id: string };

  /** Waits until every delivery of the event is finished; returns them with attempts. */
  const settled = (eventId: string, timeoutMs = 8000) =>
    waitFor(
      async () => {
        const deliveries = await api.prisma.delivery.findMany({
          where: { eventId },
          include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
          orderBy: { createdAt: 'asc' },
        });
        const done =
          deliveries.length > 0 &&
          deliveries.every((d) => d.status !== 'PENDING');
        return done ? deliveries : undefined;
      },
      { timeoutMs },
    );

  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  describe('retries', () => {
    it.each([500, 502, 503, 429, 408])(
      'HTTP %i is retried until attempts run out, then dead-lettered',
      async (status) => {
        await createEndpoint();
        receiver.respondWith({ status });
        const [delivery] = await settled((await sendEvent()).id);

        expect(delivery).toMatchObject({
          status: 'FAILED',
          attemptCount: MAX_ATTEMPTS,
          lastError: `HTTP ${status}`,
          nextAttemptAt: null,
        });
        expect(delivery.completedAt).not.toBeNull();
        expect(delivery.attempts.map((a) => a.attemptNumber)).toEqual([
          1, 2, 3, 4,
        ]);
        expect(new Set(delivery.attempts.map((a) => a.outcome))).toEqual(
          new Set(['RETRYABLE_FAILURE']),
        );
        expect(receiver.requests).toHaveLength(MAX_ATTEMPTS);
      },
    );

    it.each([400, 401, 403, 404, 410, 422, 301])(
      'HTTP %i is a permanent failure: dead-lettered after one attempt',
      async (status) => {
        await createEndpoint();
        receiver.respondWith({ status });
        const [delivery] = await settled((await sendEvent()).id);

        expect(delivery).toMatchObject({ status: 'FAILED', attemptCount: 1 });
        expect(delivery.attempts[0].outcome).toBe('PERMANENT_FAILURE');
        await sleep(300); // longer than the whole retry schedule
        expect(receiver.requests).toHaveLength(1);
      },
    );

    it('a receiver that is down is retried, then dead-lettered', async () => {
      await createEndpoint({ url: await unusedPortUrl() });
      const [delivery] = await settled((await sendEvent()).id);
      expect(delivery).toMatchObject({
        status: 'FAILED',
        attemptCount: MAX_ATTEMPTS,
      });
      expect(delivery.lastError).toMatch(/^ECONNREFUSED/);
      for (const attempt of delivery.attempts) {
        expect(attempt).toMatchObject({
          outcome: 'RETRYABLE_FAILURE',
          statusCode: null,
        });
      }
    });

    it('a receiver that recovers gets the event: 500, 500, then 200', async () => {
      const endpoint = await createEndpoint();
      let calls = 0;
      receiver.respondWith(() => ({ status: ++calls <= 2 ? 500 : 200 }));
      const [delivery] = await settled((await sendEvent()).id);

      expect(delivery).toMatchObject({
        status: 'SUCCEEDED',
        attemptCount: 3,
        lastError: null,
      });
      expect(delivery.attempts.map((a) => a.outcome)).toEqual([
        'RETRYABLE_FAILURE',
        'RETRYABLE_FAILURE',
        'SUCCESS',
      ]);
      // Every retry is the same event, so receivers can dedupe on webhook-id.
      expect(
        new Set(receiver.requests.map((r) => r.headers['webhook-id'])).size,
      ).toBe(1);
      const ep = await api.prisma.endpoint.findUniqueOrThrow({
        where: { id: endpoint.id },
      });
      expect(ep.consecutiveFailures).toBe(0);
    });

    it('a slow receiver times out once, then succeeds on the retry', async () => {
      await createEndpoint();
      let calls = 0;
      receiver.respondWith(() =>
        ++calls === 1 ? { status: 200, delayMs: 1500 } : { status: 200 },
      );
      const [delivery] = await settled((await sendEvent()).id);

      expect(delivery.status).toBe('SUCCEEDED');
      expect(delivery.attempts[0]).toMatchObject({
        outcome: 'RETRYABLE_FAILURE',
        error: 'Timeout after 1000ms',
      });
      expect(delivery.attempts[1].outcome).toBe('SUCCESS');
    });

    it('while retrying, the delivery stays PENDING with the next attempt scheduled', async () => {
      const processor = worker.get(DeliveryProcessor);
      await processor.worker.pause(); // so we can look at the state between attempts
      try {
        await createEndpoint();
        receiver.respondWith({ status: 503 });
        const event = await sendEvent();
        const created = await api.prisma.delivery.findFirstOrThrow({
          where: { eventId: event.id },
        });

        const before = Date.now();
        const result = await worker
          .get(DeliveryAttemptService)
          .attempt(created.id, 1);
        expect(result).toBe('retrying');

        const delivery = await api.prisma.delivery.findUniqueOrThrow({
          where: { id: created.id },
        });
        expect(delivery).toMatchObject({
          status: 'PENDING',
          attemptCount: 1,
          lastError: 'HTTP 503',
          completedAt: null,
        });
        // Full jitter on a 50ms first delay: somewhere in [now, now + 50ms].
        const dueIn = delivery.nextAttemptAt!.getTime() - before;
        expect(dueIn).toBeGreaterThanOrEqual(-5);
        expect(dueIn).toBeLessThanOrEqual(100);

        const queue = worker.get<Queue>(getQueueToken(DELIVERY_QUEUE));
        const next = await queue.getJob(`${created.id}_2`);
        expect(next?.data).toEqual({
          deliveryId: created.id,
          attemptNumber: 2,
        });
        expect(next!.opts.delay).toBeLessThanOrEqual(50);
      } finally {
        await processor.worker.resume();
      }
    });
  });

  /** A failure of ours (Postgres, Redis), as opposed to the receiver's. */
  describe('a failure of ours, not the receiver', () => {
    // The Nest testing logger prints only errors, and prints them to the console.
    // The spies see everything the worker logs and keep the output quiet.
    const spyOnLoggerError = () =>
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const spyOnLoggerWarn = () =>
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    let errors: ReturnType<typeof spyOnLoggerError>;
    let warnings: ReturnType<typeof spyOnLoggerWarn>;
    beforeEach(() => {
      errors = spyOnLoggerError();
      warnings = spyOnLoggerWarn();
    });
    afterEach(() => {
      errors.mockRestore();
      warnings.mockRestore();
    });

    /** What was logged with `logger.error({ ...context }, message)`, in order, if the message has `text`. */
    const logged = (spy: typeof errors | typeof warnings, text: string) =>
      spy.mock.calls
        .map(([context, message]) => ({
          context: context as Record<string, unknown>,
          message: String(message),
        }))
        .filter(({ message }) => message.includes(text));

    it('a failure before the send is still retried by BullMQ: nothing went out, so a retry sends nothing twice', async () => {
      await createEndpoint({ rateLimitPerSecond: 10 });
      const bucket = worker.get(TokenBucket);
      const take = bucket.take.bind(bucket);
      let takes = 0;
      bucket.take = (key, rate) =>
        ++takes === 1
          ? Promise.reject(new Error('Redis is down'))
          : take(key, rate);
      try {
        const [delivery] = await settled((await sendEvent()).id);
        expect(delivery).toMatchObject({
          status: 'SUCCEEDED',
          attemptCount: 1,
        });
      } finally {
        bucket.take = take;
      }

      expect(receiver.requests).toHaveLength(1);
      // Logged as a warning, since BullMQ is going to try again.
      const failures = logged(warnings, 'job failed');
      expect(failures).toHaveLength(1);
      expect(failures[0].context).toMatchObject({
        queue: 'deliveries',
        attemptsMade: 1,
        attempts: 5,
        error: 'Error: Redis is down',
      });
      expect(errors).not.toHaveBeenCalled();
    });

    // BullMQ prints an error nobody listens for with console.error, as raw text, and
    // says nothing at all about a job that failed for good or stalled.
    it.each([
      ['deliveries', () => worker.get(DeliveryProcessor)],
      ['maintenance', () => worker.get(MaintenanceProcessor)],
      ['retention', () => worker.get(RetentionProcessor)],
    ])(
      'the %s worker reports its errors, failed jobs and stalled jobs to the logger',
      (queue, processor) => {
        const bullWorker = processor().worker;
        bullWorker.emit('error', new Error('connection lost'));
        bullWorker.emit('stalled', 'some-job', 'active');
        // A job on its last try, and one dropped after stalling too often (BullMQ
        // then has no job to give).
        const lastTry = {
          id: 'last-try',
          attemptsMade: 5,
          opts: { attempts: 5 },
        };
        bullWorker.emit(
          'failed',
          lastTry as unknown as Job,
          new Error('gave up'),
          'active',
        );
        bullWorker.emit(
          'failed',
          undefined,
          new Error('stalled too often'),
          'active',
        );

        const broken = logged(errors, 'worker error');
        expect(broken).toHaveLength(1);
        expect(broken[0].context).toEqual({
          queue,
          error: 'Error: connection lost',
        });
        const stalled = logged(warnings, 'stalled');
        expect(stalled).toHaveLength(1);
        expect(stalled[0].context).toEqual({ queue, jobId: 'some-job' });
        expect(logged(errors, 'out of retries').map((l) => l.context)).toEqual([
          {
            queue,
            jobId: 'last-try',
            attemptsMade: 5,
            attempts: 5,
            error: 'Error: gave up',
          },
          {
            queue,
            jobId: undefined,
            attemptsMade: undefined,
            attempts: 1,
            error: 'Error: stalled too often',
          },
        ]);
        expect(logged(warnings, 'will retry it')).toEqual([]);
      },
    );
  });

  describe('auto-disable', () => {
    it('disables an endpoint after 3 dead-lettered deliveries in a row, and says why', async () => {
      const endpoint = await createEndpoint();
      receiver.respondWith({ status: 400 });
      for (let i = 0; i < 3; i++) await settled((await sendEvent({ i })).id);

      const res = await api
        .http()
        .get(`/v1/endpoints/${endpoint.id}`)
        .set(auth)
        .expect(200);
      expect(res.body).toMatchObject({
        enabled: false,
        consecutiveFailures: 3,
        disabledReason: 'Auto-disabled after 3 consecutive failed deliveries',
      });
      expect(res.body.disabledAt).not.toBeNull();

      // New events no longer go to it.
      const next = await sendEvent();
      expect(
        await api.prisma.delivery.count({ where: { eventId: next.id } }),
      ).toBe(0);
    });

    it('a success resets the streak', async () => {
      const endpoint = await createEndpoint();
      let status = 400;
      receiver.respondWith(() => ({ status }));
      for (let i = 0; i < 2; i++) await settled((await sendEvent()).id);
      status = 200;
      await settled((await sendEvent()).id);
      status = 400;
      for (let i = 0; i < 2; i++) await settled((await sendEvent()).id);

      const ep = await api.prisma.endpoint.findUniqueOrThrow({
        where: { id: endpoint.id },
      });
      expect(ep).toMatchObject({ enabled: true, consecutiveFailures: 2 });
    });

    it('a success does not write the endpoint row when there is no streak to reset', async () => {
      // Regression: an unconditional reset made every delivery to an endpoint
      // queue for the same row lock (found by the load test).
      const endpoint = await createEndpoint();
      const before = await api.prisma.endpoint.findUniqueOrThrow({
        where: { id: endpoint.id },
      });
      await settled((await sendEvent()).id);
      const after = await api.prisma.endpoint.findUniqueOrThrow({
        where: { id: endpoint.id },
      });
      expect(after.updatedAt).toEqual(before.updatedAt);
    });

    it('retries in progress do not count; only dead-lettered deliveries do', async () => {
      const endpoint = await createEndpoint();
      let calls = 0;
      receiver.respondWith(() => ({ status: ++calls % 2 === 1 ? 500 : 200 }));
      for (let i = 0; i < 3; i++) await settled((await sendEvent()).id);
      const ep = await api.prisma.endpoint.findUniqueOrThrow({
        where: { id: endpoint.id },
      });
      expect(ep).toMatchObject({ enabled: true, consecutiveFailures: 0 });
    });
  });

  describe('dead-letter view: GET /v1/endpoints/:id/deliveries', () => {
    it('filters by status and shows the event type and last error', async () => {
      const endpoint = await createEndpoint();
      let status = 200;
      receiver.respondWith(() => ({ status }));
      const ok = await sendEvent();
      await settled(ok.id);
      status = 404;
      const bad = await sendEvent();
      await settled(bad.id);

      const failed = await api
        .http()
        .get(`/v1/endpoints/${endpoint.id}/deliveries`)
        .query({ status: 'FAILED' })
        .set(auth)
        .expect(200);
      expect(failed.body.data).toEqual([
        expect.objectContaining({
          eventId: bad.id,
          eventType: 'order.paid',
          status: 'FAILED',
          lastError: 'HTTP 404',
        }),
      ]);

      const all = await api
        .http()
        .get(`/v1/endpoints/${endpoint.id}/deliveries`)
        .set(auth)
        .expect(200);
      expect(all.body.data.map((d: { eventId: string }) => d.eventId)).toEqual([
        bad.id,
        ok.id,
      ]);
    });

    it('rejects an unknown status and hides other tenants', async () => {
      const endpoint = await createEndpoint();
      await api
        .http()
        .get(`/v1/endpoints/${endpoint.id}/deliveries`)
        .query({ status: 'LOST' })
        .set(auth)
        .expect(400);
      const other = appAuth((await createApplication(api, 'Other')).apiKey);
      await api
        .http()
        .get(`/v1/endpoints/${endpoint.id}/deliveries`)
        .set(other)
        .expect(404);
    });
  });

  describe('GET /v1/events delivery counts', () => {
    it('shows how each event fared, per status', async () => {
      await createEndpoint({ url: `${receiver.url}/ok` });
      await createEndpoint({ url: `${receiver.url}/bad` });
      receiver.respondWith((r) => ({ status: r.path === '/bad' ? 400 : 200 }));
      const event = await sendEvent();
      await settled(event.id);

      const res = await api.http().get('/v1/events').set(auth).expect(200);
      expect(res.body.data[0]).toMatchObject({
        id: event.id,
        deliveryCounts: { PENDING: 0, SUCCEEDED: 1, FAILED: 1 },
      });
    });
  });

  describe('replay', () => {
    it('POST /v1/events/:id/replay re-delivers a dead-lettered event once the receiver is fixed', async () => {
      await createEndpoint();
      receiver.respondWith({ status: 410 });
      const event = await sendEvent();
      const [original] = await settled(event.id);
      expect(original.status).toBe('FAILED');

      receiver.respondWith({ status: 200 });
      const res = await api
        .http()
        .post(`/v1/events/${event.id}/replay`)
        .set(auth)
        .expect(202);
      expect(res.body.data).toEqual([
        expect.objectContaining({
          isReplay: true,
          status: 'PENDING',
          attemptCount: 0,
        }),
      ]);
      expect(res.body.skippedDisabledEndpointIds).toEqual([]);

      const deliveries = await settled(event.id);
      expect(deliveries.map((d) => [d.isReplay, d.status])).toEqual([
        [false, 'FAILED'], // history is kept
        [true, 'SUCCEEDED'],
      ]);
      const attempts = await api
        .http()
        .get(`/v1/events/${event.id}/attempts`)
        .set(auth)
        .expect(200);
      expect(
        attempts.body.data.map((a: { outcome: string }) => a.outcome),
      ).toEqual(['PERMANENT_FAILURE', 'SUCCESS']);
    });

    it.each([
      [
        'POST /v1/events/:id/replay',
        (id: string, _e: string) => `/v1/events/${id}/replay`,
      ],
      [
        'POST /v1/events/:id/endpoints/:endpointId/replay',
        (id: string, endpointId: string) =>
          `/v1/events/${id}/endpoints/${endpointId}/replay`,
      ],
    ])(
      '%s answers 404, not 500, when the event is deleted while the replay is being created',
      async (_name, path) => {
        const endpoint = await createEndpoint();
        receiver.respondWith({ status: 410 });
        const event = await sendEvent();
        await settled(event.id);

        // Retention's DELETE is in flight (uncommitted): the event is still visible
        // to the replay's checks, but its INSERT must wait on the deleted row.
        const purge = await holdTransaction(api.prisma, (tx) =>
          tx.event.delete({ where: { id: event.id } }),
        );
        const replaying = api
          .http()
          .post(path(event.id, endpoint.id))
          .set(auth)
          .then((res) => res);
        await waitForBlockedQuery(api.prisma);
        purge.commit();
        await purge.done;

        const res = await replaying;
        expect(res.status).toBe(404);
        expect(await api.prisma.delivery.count()).toBe(0);
      },
    );

    it('only replays endpoints whose latest delivery failed', async () => {
      await createEndpoint({ url: `${receiver.url}/ok` });
      await createEndpoint({ url: `${receiver.url}/bad` });
      receiver.respondWith((r) => ({ status: r.path === '/bad' ? 400 : 200 }));
      const event = await sendEvent();
      await settled(event.id);
      receiver.reset();

      await api
        .http()
        .post(`/v1/events/${event.id}/replay`)
        .set(auth)
        .expect(202);
      await settled(event.id);
      expect(receiver.requests.map((r) => r.path)).toEqual(['/bad']);

      // Now nothing has failed: replay is a no-op.
      const again = await api
        .http()
        .post(`/v1/events/${event.id}/replay`)
        .set(auth)
        .expect(202);
      expect(again.body.data).toEqual([]);
    });

    it('skips endpoints that are disabled and lists them', async () => {
      const endpoint = await createEndpoint();
      receiver.respondWith({ status: 400 });
      const event = await sendEvent();
      await settled(event.id);
      await api
        .http()
        .patch(`/v1/endpoints/${endpoint.id}`)
        .set(auth)
        .send({ enabled: false });

      const res = await api
        .http()
        .post(`/v1/events/${event.id}/replay`)
        .set(auth)
        .expect(202);
      expect(res.body).toEqual({
        data: [],
        skippedDisabledEndpointIds: [endpoint.id],
      });
    });

    describe('to a single endpoint', () => {
      it('re-sends even a successful delivery, with the same webhook-id', async () => {
        const endpoint = await createEndpoint();
        const event = await sendEvent();
        await settled(event.id);

        await api
          .http()
          .post(`/v1/events/${event.id}/endpoints/${endpoint.id}/replay`)
          .set(auth)
          .expect(202);
        await waitFor(async () => receiver.requests.length === 2);
        expect(receiver.requests.map((r) => r.headers['webhook-id'])).toEqual([
          event.id,
          event.id,
        ]);
      });

      it('can backfill an endpoint created after the event', async () => {
        const event = await sendEvent();
        const late = await createEndpoint();
        const res = await api
          .http()
          .post(`/v1/events/${event.id}/endpoints/${late.id}/replay`)
          .set(auth)
          .expect(202);
        expect(res.body).toMatchObject({ endpointId: late.id, isReplay: true });
        await settled(event.id);
        expect(receiver.requests).toHaveLength(1);
      });

      it('refuses a disabled endpoint (409)', async () => {
        const endpoint = await createEndpoint();
        const event = await sendEvent();
        await settled(event.id);
        await api
          .http()
          .patch(`/v1/endpoints/${endpoint.id}`)
          .set(auth)
          .send({ enabled: false });
        const res = await api
          .http()
          .post(`/v1/events/${event.id}/endpoints/${endpoint.id}/replay`)
          .set(auth)
          .expect(409);
        expect(res.body.message).toMatch(/disabled/);
      });

      it('refuses while a delivery to that endpoint is still in progress (409)', async () => {
        const endpoint = await createEndpoint();
        const event = await sendEvent();
        await settled(event.id);
        await api.prisma.delivery.create({
          data: {
            eventId: event.id,
            endpointId: endpoint.id,
            nextAttemptAt: new Date(Date.now() + 3_600_000),
          },
        });
        await api
          .http()
          .post(`/v1/events/${event.id}/endpoints/${endpoint.id}/replay`)
          .set(auth)
          .expect(409);
      });

      it("404s for another tenant's event or endpoint", async () => {
        const endpoint = await createEndpoint();
        const event = await sendEvent();
        const other = appAuth((await createApplication(api, 'Other')).apiKey);
        const theirs = (
          await api
            .http()
            .post('/v1/endpoints')
            .set(other)
            .send({ url: `${receiver.url}/theirs` })
            .expect(201)
        ).body;

        await api
          .http()
          .post(`/v1/events/${event.id}/endpoints/${endpoint.id}/replay`)
          .set(other)
          .expect(404);
        await api
          .http()
          .post(`/v1/events/${event.id}/endpoints/${theirs.id}/replay`)
          .set(auth)
          .expect(404);
        await api
          .http()
          .post(`/v1/events/${event.id}/replay`)
          .set(other)
          .expect(404);
      });
    });
  });

  describe('per-endpoint rate limiting', () => {
    it('the token bucket allows a burst of `rate`, then hands out slots in line', async () => {
      const bucket = worker.get(TokenBucket);
      const key = `test-${Date.now()}`;
      const waits = [];
      for (let i = 0; i < 8; i++) waits.push(await bucket.take(key, 5));
      expect(waits.slice(0, 5)).toEqual([0, 0, 0, 0, 0]);
      // 1 token per 200ms at 5/s: each caller over the limit gets the next
      // slot, not the same "try again in 200ms" (which made them all collide).
      const [w1, w2, w3] = waits.slice(5);
      expect(w1).toBeGreaterThan(0);
      expect(w1).toBeLessThanOrEqual(200);
      expect(w2 - w1).toBeGreaterThanOrEqual(180);
      expect(w3 - w2).toBeGreaterThanOrEqual(180);
      expect(await bucket.take(`${key}-other`, 5)).toBe(0); // buckets are independent
    });

    it('the token bucket refills once the reserved slots have passed', async () => {
      const bucket = worker.get(TokenBucket);
      const key = `test-${Date.now()}`;
      for (let i = 0; i < 5; i++) await bucket.take(key, 5);
      const reserved = await bucket.take(key, 5);
      await sleep(reserved + 200 + 20); // the reserved token, then one more
      expect(await bucket.take(key, 5)).toBe(0);
    });

    it('spreads deliveries out without using up attempts', async () => {
      await createEndpoint({ rateLimitPerSecond: 2 });
      const events = [];
      for (let i = 0; i < 6; i++) events.push(await sendEvent({ i }));
      for (const event of events) await settled(event.id, 10_000);

      const times = receiver.requests
        .map((r) => r.receivedAt.getTime())
        .sort((a, b) => a - b);
      expect(times).toHaveLength(6);
      // Burst of 2, then 2 per second: the last of 6 can't arrive before ~2s.
      expect(times[5] - times[0]).toBeGreaterThanOrEqual(1500);

      const attempts = await api.prisma.deliveryAttempt.findMany();
      expect(attempts).toHaveLength(6);
      expect(
        attempts.every((a) => a.attemptNumber === 1 && a.outcome === 'SUCCESS'),
      ).toBe(true);
    });

    it('each delayed delivery wakes up once, instead of polling the limiter', async () => {
      const bucket = worker.get(TokenBucket);
      const take = bucket.take.bind(bucket);
      let takes = 0;
      bucket.take = (key, rate) => {
        takes += 1;
        return take(key, rate);
      };
      try {
        await createEndpoint({ rateLimitPerSecond: 2 });
        const events = [];
        for (let i = 0; i < 6; i++) events.push(await sendEvent({ i }));
        for (const event of events) await settled(event.id, 10_000);
      } finally {
        bucket.take = take;
      }
      // One token per delivery. Before reservations, the 4 delayed jobs all
      // retried every ~500ms until they won a token.
      expect(takes).toBe(6);
      expect(receiver.requests).toHaveLength(6);
    });

    it('rate-limited deliveries use up no attempts', async () => {
      await createEndpoint({ rateLimitPerSecond: 2 });
      const events = [];
      for (let i = 0; i < 4; i++) events.push(await sendEvent({ i }));
      for (const event of events) await settled(event.id, 10_000);
      const attempts = await api.prisma.deliveryAttempt.findMany();
      expect(attempts).toHaveLength(4);
      expect(
        attempts.every((a) => a.attemptNumber === 1 && a.outcome === 'SUCCESS'),
      ).toBe(true);
    });

    it('does not slow down endpoints without a limit', async () => {
      await createEndpoint();
      const started = Date.now();
      for (let i = 0; i < 6; i++) await sendEvent({ i });
      await waitFor(async () => receiver.requests.length === 6);
      expect(Date.now() - started).toBeLessThan(1500);
    });
  });

  describe('secret rotation', () => {
    it('signs with both secrets for 24h so receivers can switch without downtime', async () => {
      const endpoint = await createEndpoint();
      const res = await api
        .http()
        .post(`/v1/endpoints/${endpoint.id}/secret/rotate`)
        .set(auth)
        .expect(200);
      const newSecret: string = res.body.secret;
      expect(newSecret).toMatch(/^whsec_/);
      expect(newSecret).not.toBe(endpoint.secret);
      const validUntil = new Date(res.body.previousSecretValidUntil).getTime();
      expect(validUntil - Date.now()).toBeGreaterThan(23.9 * 3_600_000);

      const secret = await api
        .http()
        .get(`/v1/endpoints/${endpoint.id}/secret`)
        .set(auth)
        .expect(200);
      expect(secret.body.secret).toBe(newSecret);

      await settled((await sendEvent()).id);
      const { headers, rawBody } = receiver.requests[0];
      expect(String(headers['webhook-signature']).split(' ')).toHaveLength(2);
      expect(() =>
        verifyWebhook(endpoint.secret, headers, rawBody),
      ).not.toThrow();
      expect(() => verifyWebhook(newSecret, headers, rawBody)).not.toThrow();
    });

    it('stops signing with the old secret once the overlap is over', async () => {
      const endpoint = await createEndpoint();
      const { body } = await api
        .http()
        .post(`/v1/endpoints/${endpoint.id}/secret/rotate`)
        .set(auth)
        .expect(200);
      await api.prisma.endpoint.update({
        where: { id: endpoint.id },
        data: { previousSecretExpiresAt: new Date(Date.now() - 1000) },
      });

      await settled((await sendEvent()).id);
      const { headers, rawBody } = receiver.requests[0];
      expect(() => verifyWebhook(body.secret, headers, rawBody)).not.toThrow();
      expect(() => verifyWebhook(endpoint.secret, headers, rawBody)).toThrow();
    });
  });
});
