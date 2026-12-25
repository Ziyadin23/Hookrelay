import { jest } from '@jest/globals';
import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { TestingModule } from '@nestjs/testing';
import type { Job, Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { DeliveryAttemptService } from '../src/delivery/delivery-attempt.service.js';
import { DeliveryProcessor } from '../src/delivery/delivery.processor.js';
import { MaintenanceProcessor } from '../src/delivery/maintenance.processor.js';
import { Reconciler } from '../src/delivery/reconciler.js';
import { RetentionProcessor } from '../src/delivery/retention.processor.js';
import {
  DELIVERY_QUEUE,
  DeliveryJobData,
} from '../src/queue/queue.constants.js';
import { TokenBucket } from '../src/rate-limit/token-bucket.js';
import { REDIS } from '../src/redis/redis.module.js';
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

    // Receivers keep a 5-minute tolerance on webhook-timestamp, and a retry may
    // be sent hours after the first attempt. That only works if every attempt is
    // signed when it is SENT, not once per delivery.
    it('every retry is signed afresh: a later webhook-timestamp, a signature over it, the same webhook-id', async () => {
      const endpoint = await createEndpoint();
      // The timestamp is in whole seconds and these retries are milliseconds
      // apart, so left alone every attempt would fall in the same second. The
      // receiver therefore answers a failure (500) only once the clock has reached
      // the next second: whatever the (jittered) retry delay, the next attempt is
      // then sent in a later second than the one before. (A short RETRY_SCHEDULE
      // would not do: the delay is random between 0 and the schedule, so even
      // 30 s retries share a second now and then.)
      const untilNextSecond = () => 1000 - (Date.now() % 1000) + 5;
      let calls = 0;
      receiver.respondWith(() =>
        ++calls <= 2
          ? { status: 500, delayMs: untilNextSecond() }
          : { status: 200 },
      );
      const event = await sendEvent();
      await settled(event.id, 15_000);

      expect(receiver.requests).toHaveLength(3);
      const timestamps = receiver.requests.map((r) =>
        Number(r.headers['webhook-timestamp']),
      );
      timestamps.slice(1).forEach((timestamp, i) => {
        expect(timestamp).toBeGreaterThan(timestamps[i]);
      });
      // Each signature is over its own attempt's timestamp and body.
      for (const { headers, rawBody } of receiver.requests) {
        expect(() =>
          verifyWebhook(endpoint.secret, headers, rawBody),
        ).not.toThrow();
      }
      // The same event on every attempt: what receivers dedupe on.
      expect(receiver.requests.map((r) => r.headers['webhook-id'])).toEqual([
        event.id,
        event.id,
        event.id,
      ]);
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

  /**
   * A failure of ours (Postgres, Redis), as opposed to the receiver's. What
   * matters is whether the request has gone out: before that, running the job
   * again sends nothing twice; after it, every run sends again (issue #82).
   */
  describe('a failure of ours, not the receiver', () => {
    const deliveryQueue = () =>
      worker.get<Queue<DeliveryJobData>>(getQueueToken(DELIVERY_QUEUE));
    /**
     * BullMQ stores a job's wait as (when it should run) - (now), and a few
     * milliseconds pass between the processor choosing the wait and that sum.
     */
    const CLOCK_SLACK_MS = 100;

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

    describe('a request that went out, but Postgres refuses to record', () => {
      let eventId: string;
      let deliveryId: string;

      const acceptAttemptRecords = () =>
        api.prisma.$executeRawUnsafe(
          'ALTER TABLE delivery_attempts DROP CONSTRAINT IF EXISTS refuse_attempts',
        );
      /**
       * From now on Postgres refuses every new attempt row, as a database that
       * has stopped taking writes would (a failover, a full disk). The delivery
       * can still be read, so the worker still sends.
       */
      const refuseAttemptRecords = async () => {
        await acceptAttemptRecords();
        await api.prisma.$executeRawUnsafe(
          'ALTER TABLE delivery_attempts ADD CONSTRAINT refuse_attempts CHECK (false) NOT VALID',
        );
      };

      /** The job of the delivery's first attempt: still in Redis, or gone. */
      const attemptJob = () => deliveryQueue().getJob(`${deliveryId}_1`);

      beforeEach(async () => {
        await createEndpoint();
        await refuseAttemptRecords();
        eventId = (await sendEvent()).id;
        deliveryId = (
          await api.prisma.delivery.findFirstOrThrow({ where: { eventId } })
        ).id;
        // The worker sends, fails to record, and the job ends up waiting in Redis.
        // (BullMQ's own retry leaves a failed job in the same state; the tests
        // below tell the two apart.)
        await waitFor(async () => (await attemptJob())?.isDelayed());
      });
      afterEach(acceptAttemptRecords);

      it('logs the failure, with what is needed to follow it', () => {
        const failures = logged(errors, 'could not be recorded');
        expect(failures).toHaveLength(1);
        expect(failures[0].context).toMatchObject({
          deliveryId,
          attempt: 1,
          attemptsMade: 0,
          sqlState: '23514', // check_violation, which is what the constraint raises
          error: expect.any(String),
        });
      });

      it('sets the job aside to wait, instead of failing it for BullMQ to retry (and send again)', async () => {
        const job = await attemptJob();
        expect(job).toMatchObject({ attemptsMade: 0 }); // no BullMQ retry was used
        expect(job!.delay).toBeGreaterThanOrEqual(2_500 - CLOCK_SLACK_MS);
        expect(receiver.requests).toHaveLength(1);
      });

      it('is not re-added by the reconciler, however late it runs: its job is still in Redis', async () => {
        const reconciler = worker.get(Reconciler);
        for (const hours of [1, 2, 3]) {
          const later = new Date(Date.now() + hours * 3_600_000);
          expect(await reconciler.reconcile(later)).toBe(0);
        }
        expect(receiver.requests).toHaveLength(1);
      });

      it('waits twice as long each time it fails again, and outlasts the five tries BullMQ would give it', async () => {
        // The longest pause after the 1st, 2nd, ... failure. The pause is
        // somewhere between half of that and all of it (jitter).
        const longest = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000];
        for (const [index, ceiling] of longest.entries()) {
          const failures = index + 1;
          const job = await attemptJob();
          // BullMQ would have dropped a job that failed five times; this is the sixth.
          expect(job).toBeDefined();
          expect(job!.data).toMatchObject({ recordFailures: failures });
          expect(job!.delay).toBeGreaterThanOrEqual(
            ceiling / 2 - CLOCK_SLACK_MS,
          );
          expect(job!.delay).toBeLessThanOrEqual(ceiling);
          if (failures === longest.length) break;

          // End the pause now, as the clock would, and wait for the next failure.
          await job!.promote();
          await waitFor(
            async () =>
              receiver.requests.length === failures + 1 &&
              (await attemptJob())?.isDelayed(),
          );
        }

        const later = new Date(Date.now() + 3_600_000);
        expect(await worker.get(Reconciler).reconcile(later)).toBe(0);
        expect(receiver.requests).toHaveLength(longest.length); // one send per run
      });

      it('is sent again once Postgres takes the record, and recorded as the one attempt it is', async () => {
        await acceptAttemptRecords();
        await (await attemptJob())!.promote(); // the wait is over
        const [delivery] = await settled(eventId);

        expect(delivery).toMatchObject({
          status: 'SUCCEEDED',
          attemptCount: 1,
        });
        expect(delivery.attempts.map((a) => a.outcome)).toEqual(['SUCCESS']);
        // At-least-once: the first send could not be recorded, so it goes again,
        // with the same webhook-id for the receiver to dedupe on.
        expect(receiver.requests.map((r) => r.headers['webhook-id'])).toEqual([
          eventId,
          eventId,
        ]);
      });
    });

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

    it('a delivery deleted while its request is in flight is dropped quietly: nothing is left to record or to send again', async () => {
      const endpoint = await createEndpoint();
      receiver.respondWith({ status: 200, delayMs: 500 });
      const event = await sendEvent();
      await waitFor(async () => receiver.requests.length === 1); // the request is out
      const delivery = await api.prisma.delivery.findFirstOrThrow({
        where: { eventId: event.id },
      });
      await api.prisma.endpoint.delete({ where: { id: endpoint.id } }); // and takes its deliveries with it

      // The receiver answers, the worker finds nothing to record into, the job ends.
      await waitFor(
        async () =>
          (await deliveryQueue().getJob(`${delivery.id}_1`)) === undefined,
        { timeoutMs: 2_000 },
      );
      expect(logged(errors, 'could not be recorded')).toEqual([]);
      expect(receiver.requests).toHaveLength(1);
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
      receiver.respondWith({ status: 400 });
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
        receiver.respondWith({ status: 400 });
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

    // The twin of "is not thrown off by a clock that stepped backwards" in
    // test/ingest-token-bucket.e2e-spec.ts. The script reads Redis's own clock,
    // which a test can't fake, so these write the bucket as a backwards step
    // leaves it: empty, and stamped an hour ahead of that clock.
    describe('after the clock of Redis stepped backwards', () => {
      const stampAnHourAhead = (key: string) =>
        worker
          .get<Redis>(REDIS)
          .hset(
            `hookrelay:ratelimit:${key}`,
            'tokens',
            '0',
            'ts',
            String(Date.now() + 3_600_000),
          );

      it('the token bucket is not thrown off: the wait is one slot, not an hour', async () => {
        const bucket = worker.get(TokenBucket);
        const key = `test-clock-${Date.now()}`;
        await stampAnHourAhead(key);

        // No token left, so the one reserved is 1/5 s away.
        expect(await bucket.take(key, 5)).toBe(200);
      });

      it('the token bucket recovers: it is stamped with the present again, so it refills as usual', async () => {
        const bucket = worker.get(TokenBucket);
        const key = `test-recovers-${Date.now()}`;
        await stampAnHourAhead(key);

        const reserved = await bucket.take(key, 5);
        expect(reserved).toBe(200);
        // Still stamped an hour ahead, it would not refill for an hour.
        await sleep(reserved + 200 + 100); // the reserved token, then one more
        expect(await bucket.take(key, 5)).toBe(0);
      });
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

    // A delivery that has to wait for its slot reserves it at the limit in force
    // at the time, and sleeps until then (once: nothing wakes it in between).
    // The reservation only counts under the rate it was made at, so a job that
    // wakes at its slot and finds another rate takes a token at the current one.
    // That is how a lowered limit reaches a backlog reserved at the old rate. A
    // raised or removed limit does not wake a job that is still asleep, so those
    // are not tested here (see PLAN.md 5.6).
    describe('changing the limit while deliveries wait', () => {
      const patchEndpoint = (id: string, body: object) =>
        api
          .http()
          .patch(`/v1/endpoints/${id}`)
          .set(auth)
          .send(body)
          .expect(200);

      /**
       * `count` events sent at once to an endpoint limited to `rate` a second,
       * until `arrived` of them are at the receiver. The rest are then parked
       * for slots reserved at that rate.
       */
      const backlog = async (rate: number, count: number, arrived: number) => {
        const endpoint = await createEndpoint({ rateLimitPerSecond: rate });
        for (let i = 0; i < count; i++) await sendEvent({ i });
        await waitFor(async () => receiver.requests.length >= arrived);
        return endpoint;
      };

      it('lowering the limit applies it to the backlog, not only to new events', async () => {
        // 30 events at 10 a second: 10 go at once, the rest were reserved 100 ms apart.
        const endpoint = await backlog(10, 30, 5);
        const before = receiver.requests.length;
        await patchEndpoint(endpoint.id, { rateLimitPerSecond: 2 });

        // A few deliveries may already have been on their way; after them the
        // arrivals are 500 ms apart, where the old reservations were 100 ms.
        await waitFor(async () => receiver.requests.length >= before + 6, {
          timeoutMs: 8000,
        });
        const [, , , a, b, c] = receiver.requests
          .slice(before, before + 6)
          .map((r) => r.receivedAt.getTime());
        expect(b - a).toBeGreaterThan(350);
        expect(c - b).toBeGreaterThan(350);
      });

      it('lowering the limit does not make a new event queue behind the old schedule', async () => {
        const endpoint = await backlog(10, 30, 5);
        await patchEndpoint(endpoint.id, { rateLimitPerSecond: 2 });
        await sendEvent({ n: 'new' });

        // The old reservations left about 20 tokens of debt in the bucket. At the
        // new 2 a second that would be 10 s for the new event, but the new limit
        // has a bucket of its own.
        await waitFor(
          async () =>
            receiver.requests.some(
              (r) => JSON.parse(r.rawBody.toString()).data?.n === 'new',
            ),
          { timeoutMs: 4000 },
        );
      });

      it('a job woken before its slot goes back to sleep until it', async () => {
        const queue = worker.get<Queue>(getQueueToken(DELIVERY_QUEUE));
        // 4 events at 2 a second: two go at once, the others have slots 0.5 s
        // and 1 s ahead and are parked.
        await createEndpoint({ rateLimitPerSecond: 2 });
        for (let i = 0; i < 4; i++) await sendEvent({ i });
        await waitFor(async () => (await queue.getDelayedCount()) === 2);

        // Wake them now, as a worker whose clock is behind would (or, one day, an
        // event-driven re-wake that finds the rate unchanged).
        for (const job of await queue.getDelayed()) await job.promote();

        await waitFor(async () => receiver.requests.length === 4);
        const times = receiver.requests.map((r) => r.receivedAt.getTime());
        // They kept to their slots: the last is a second after the first, not at once.
        expect(times[3] - times[0]).toBeGreaterThan(800);
      });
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
