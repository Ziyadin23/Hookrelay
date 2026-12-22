import { getQueueToken } from '@nestjs/bullmq';
import type { LoggerService } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import {
  DeliveryAttemptService,
  LEASE_MARGIN_MS,
} from '../src/delivery/delivery-attempt.service.js';
import { DeliveryQueue } from '../src/queue/delivery-queue.js';
import { DELIVERY_QUEUE, deliveryJobId } from '../src/queue/queue.constants.js';
import { EndpointConcurrencyLimiter } from '../src/rate-limit/endpoint-concurrency-limiter.js';
import { TokenBucket } from '../src/rate-limit/token-bucket.js';
import { REDIS } from '../src/redis/redis.module.js';
import { configWith } from './helpers/config-override.js';
import { HangingReceiver } from './helpers/hanging-receiver.js';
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

/**
 * ENDPOINT_MAX_CONCURRENCY for these tests. The test environment's worker has 5
 * slots, so a hung endpoint can take all of them unless the limit holds it to 2.
 */
const LIMIT = 2;
/**
 * DELIVERY_TIMEOUT_MS for these tests (the test environment's is 1s). Long enough
 * that no hung request is cut off by its timeout in the middle of a test, short
 * enough that a job put back, which waits a quarter to the whole of it, is soon
 * back.
 */
const TIMEOUT_MS = 2000;
/** More events than a worker has slots, so an unlimited queue would be filled by them. */
const BURST = 12;

const BOT_TOKEN = '123456789:AAHfakeTokenForTestsOnly_abcdefghij';

/** An application, with the header that authenticates as it. */
type Tenant = { id: string; auth: { Authorization: string } };

/** A logger that keeps what it is given, to check what the worker logs and at which level. */
class CapturingLogger implements LoggerService {
  readonly entries: { level: string; args: unknown[] }[] = [];
  log = (...args: unknown[]) => this.entries.push({ level: 'log', args });
  error = (...args: unknown[]) => this.entries.push({ level: 'error', args });
  warn = (...args: unknown[]) => this.entries.push({ level: 'warn', args });
  debug = (...args: unknown[]) => this.entries.push({ level: 'debug', args });
  verbose = (...args: unknown[]) =>
    this.entries.push({ level: 'verbose', args });
}

/**
 * The per-endpoint concurrency limit, end to end: API -> Postgres + Redis ->
 * worker(s) -> receivers. Tenant A's receiver accepts connections and never
 * answers; tenant B's is healthy.
 */
describe('Per-endpoint concurrency limit (API + worker)', () => {
  let api: TestContext;
  let worker: TestingModule;
  let hung: HangingReceiver; // tenant A's: accepts a request and never answers it, until released
  let healthy: MockReceiver; // tenant B's
  let redis: Redis;
  let queue: Queue;
  let limiter: EndpointConcurrencyLimiter;
  let bucket: TokenBucket;
  let attempts: DeliveryAttemptService;
  const logs = new CapturingLogger();
  let tenantA: Tenant; // owns the endpoint that hangs
  let tenantB: Tenant; // owns the healthy one

  /** A worker with the limit, a known timeout, and Telegram's API being the hung server. */
  const startWorker = () =>
    createTestWorker((builder) =>
      builder
        .overrideProvider(ConfigService)
        .useValue(
          configWith({
            ENDPOINT_MAX_CONCURRENCY: String(LIMIT),
            DELIVERY_TIMEOUT_MS: String(TIMEOUT_MS),
            TELEGRAM_API_URL: hung.url,
          }),
        )
        .setLogger(logs),
    );

  const newTenant = async (name: string) => {
    const app = await createApplication(api, name);
    return { id: app.id, auth: appAuth(app.apiKey) };
  };

  beforeAll(async () => {
    await flushTestRedis();
    hung = await HangingReceiver.start();
    healthy = await MockReceiver.start();
    api = await createTestApp();
    worker = await startWorker();
    redis = worker.get<Redis>(REDIS);
    queue = worker.get<Queue>(getQueueToken(DELIVERY_QUEUE));
    limiter = worker.get(EndpointConcurrencyLimiter);
    bucket = worker.get(TokenBucket);
    attempts = worker.get(DeliveryAttemptService);

    // The first delivery in a process is the slowest (connections, query plans).
    // Get that out of the way, so the timing assertions below measure the limit.
    const warmUp = await newTenant('Warm-up');
    const endpoint = await createEndpoint(warmUp, `${healthy.url}/warm-up`);
    await sendEvent(warmUp);
    await waitForSucceeded(endpoint.id, 1);
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    hung.reset();
    healthy.reset();
    logs.entries.length = 0;
    tenantA = await newTenant('A');
    tenantB = await newTenant('B');
  });
  // A request left hanging would hold up the next test's reset.
  afterEach(() => hung.release());
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await healthy.close();
    await hung.close();
    await flushTestRedis();
  });

  const createEndpoint = async (
    tenant: Tenant,
    url: string,
    body: Record<string, unknown> = {},
  ) =>
    (
      await api
        .http()
        .post('/v1/endpoints')
        .set(tenant.auth)
        .send({ url, ...body })
        .expect(201)
    ).body as { id: string };

  const createTelegramEndpoint = async (
    tenant: Tenant,
    body: Record<string, unknown> = {},
  ) =>
    (
      await api
        .http()
        .post('/v1/endpoints')
        .set(tenant.auth)
        .send({
          type: 'TELEGRAM',
          telegram: { botToken: BOT_TOKEN, chatId: '-1001234567890' },
          ...body,
        })
        .expect(201)
    ).body as { id: string };

  const sendEvent = async (tenant: Tenant, payload: object = { n: 1 }) =>
    (
      await api
        .http()
        .post('/v1/events')
        .set(tenant.auth)
        .send({ eventType: 'order.paid', payload })
        .expect(202)
    ).body as { id: string };

  const sendEvents = async (tenant: Tenant, count: number) => {
    for (let i = 0; i < count; i++) await sendEvent(tenant, { i });
  };

  /**
   * Waits until `count` jobs are parked in the queue's delayed set: each was
   * picked up by a worker and put back to run later. A job comes back only
   * after a quarter of the timeout at the soonest, so right after a burst has
   * been picked up the count holds steady for a while.
   */
  const waitUntilDelayed = (count: number) =>
    waitFor(async () => (await queue.getDelayedCount()) === count);

  const waitForSucceeded = (endpointId: string, count: number) =>
    waitFor(
      async () =>
        (await api.prisma.delivery.count({
          where: { endpointId, status: 'SUCCEEDED' },
        })) === count,
      { timeoutMs: 15_000 },
    );

  /** How many slots of the endpoint are leased right now. */
  const leasesHeld = (endpointId: string) =>
    redis.zcard(`hookrelay:inflight:${endpointId}`);

  /** A delivery with no job behind it: the test decides whether and how it is enqueued. */
  const orphanDelivery = async (tenant: Tenant, endpointId: string) => {
    const event = await api.prisma.event.create({
      data: {
        applicationId: tenant.id,
        eventType: 'order.paid',
        payload: { n: 1 },
      },
    });
    return api.prisma.delivery.create({
      data: { eventId: event.id, endpointId, nextAttemptAt: new Date() },
    });
  };

  /** Counts the rate-limit tokens taken (every `bucket.take` call) while `during` runs. */
  const countingTakes = async (
    during: (takes: () => number) => Promise<void>,
  ) => {
    const take = bucket.take.bind(bucket);
    let takes = 0;
    bucket.take = (key, rate) => {
      takes += 1;
      return take(key, rate);
    };
    try {
      await during(() => takes);
    } finally {
      bucket.take = take;
    }
  };

  /** Makes `method` of `target` fail the way a Redis outage does, until restored. */
  const failing = <T extends object, K extends keyof T>(
    target: T,
    method: K,
  ) => {
    const original = target[method];
    target[method] = (() =>
      Promise.reject(new Error('redis is down'))) as unknown as T[K];
    return () => {
      target[method] = original;
    };
  };

  describe('a receiver that accepts connections and never answers', () => {
    it("doesn't make another tenant's deliveries wait", async () => {
      await createEndpoint(tenantA, `${hung.url}/a`);
      await createEndpoint(tenantB, `${healthy.url}/b`);
      await sendEvents(tenantA, BURST);
      await waitFor(async () => hung.inFlight >= LIMIT); // A's endpoint is holding its slots

      await sendEvent(tenantB);

      // The hung requests give up only after TIMEOUT_MS, so B was not waiting
      // for them to time out: it got a worker slot while they were still open.
      await waitFor(async () => healthy.requests.length === 1, {
        timeoutMs: 1000,
      });
      expect(hung.inFlight).toBe(LIMIT);
    });

    it('has at most ENDPOINT_MAX_CONCURRENCY requests open at once, however many events arrive', async () => {
      await createEndpoint(tenantA, `${hung.url}/a`);
      await sendEvents(tenantA, BURST);

      // Every job has been picked up: two started a send, the rest were put back.
      await waitUntilDelayed(BURST - LIMIT);

      expect(hung.inFlight).toBe(LIMIT);
      expect(hung.maxInFlight).toBe(LIMIT);
    });

    it('delivers every event once the receiver answers, in one attempt each: waiting uses none', async () => {
      const slow = await createEndpoint(tenantA, `${hung.url}/a`);
      await sendEvents(tenantA, BURST);
      await waitUntilDelayed(BURST - LIMIT);

      hung.release();
      await waitForSucceeded(slow.id, BURST);

      const recorded = await api.prisma.deliveryAttempt.findMany({
        where: { delivery: { endpointId: slow.id } },
      });
      expect(recorded).toHaveLength(BURST);
      expect(
        recorded.every((r) => r.attemptNumber === 1 && r.outcome === 'SUCCESS'),
      ).toBe(true);
      // A job that was put back sent nothing: one request per attempt.
      expect(hung.paths).toHaveLength(BURST);
      expect(hung.maxInFlight).toBe(LIMIT);
      expect(await leasesHeld(slow.id)).toBe(0); // every slot was given back
    });

    it('is bounded across worker processes: a second worker adds no slots for the endpoint', async () => {
      const second = await startWorker();
      try {
        await createEndpoint(tenantA, `${hung.url}/a`);
        await sendEvents(tenantA, BURST);
        await waitUntilDelayed(BURST - LIMIT);

        // Two workers have 10 slots between them; one process-local limit
        // would let each hold 2 of the endpoint's requests.
        expect(hung.maxInFlight).toBe(LIMIT);
      } finally {
        hung.release();
        await second.close();
      }
    });

    it('limits a Telegram endpoint the same way', async () => {
      // Telegram's default is 1 message a second, which would hide the concurrency limit.
      await createTelegramEndpoint(tenantA, { rateLimitPerSecond: 100 });
      await sendEvents(tenantA, BURST);

      await waitUntilDelayed(BURST - LIMIT);

      expect(hung.maxInFlight).toBe(LIMIT);
      expect(hung.paths.every((p) => p.endsWith('/sendMessage'))).toBe(true);
    });

    it('frees the slots of a worker that died mid-send once their leases expire, with nobody releasing them', async () => {
      const endpoint = await createEndpoint(tenantA, `${healthy.url}/a`);
      // Attempts in flight when their worker died: leased, and never released.
      for (let i = 0; i < LIMIT; i++) {
        await limiter.tryAcquire(endpoint.id, LIMIT, 2500);
      }

      await sendEvent(tenantA);

      await waitUntilDelayed(1); // it finds the endpoint full and waits...
      expect(healthy.requests).toHaveLength(0);
      await waitForSucceeded(endpoint.id, 1); // ...and goes once the leases are gone
      expect(healthy.requests).toHaveLength(1);
      const [delivery] = await api.prisma.delivery.findMany({
        where: { endpointId: endpoint.id },
      });
      expect(delivery.attemptCount).toBe(1);
    });

    it('logs each time a job is put back at debug level, with what is needed to follow it', async () => {
      const slow = await createEndpoint(tenantA, `${hung.url}/a`);
      await sendEvents(tenantA, 4);

      await waitUntilDelayed(4 - LIMIT);

      const putBack = logs.entries.filter((entry) =>
        entry.args.some(
          (arg) => typeof arg === 'string' && /concurrency limit/.test(arg),
        ),
      );
      expect(putBack.length).toBeGreaterThanOrEqual(4 - LIMIT);
      expect(new Set(putBack.map((entry) => entry.level))).toEqual(
        new Set(['debug']), // frequent when an endpoint is saturated: not warn, not log
      );
      expect(putBack[0].args[0]).toMatchObject({
        deliveryId: expect.any(String),
        endpointId: slow.id,
        attempt: 1,
        retryInMs: expect.any(Number),
      });
    });
  });

  describe('together with the endpoint rate limit', () => {
    it('a job put back for the limit takes no rate-limit token; each delivery takes exactly one', async () => {
      await countingTakes(async (takes) => {
        const slow = await createEndpoint(tenantA, `${hung.url}/a`, {
          rateLimitPerSecond: 100,
        });
        await sendEvents(tenantA, 6);

        await waitUntilDelayed(6 - LIMIT);
        // Only the sends that started took a token. (A job that took its token
        // first would have taken one for each of the 6 by now.)
        expect(takes()).toBe(LIMIT);

        hung.release();
        await waitForSucceeded(slow.id, 6);
        expect(takes()).toBe(6);
        expect(await leasesHeld(slow.id)).toBe(0);
      });
    });

    it('a job that already holds a reserved token keeps it when it is put back, and never takes a second', async () => {
      await countingTakes(async (takes) => {
        const endpoint = await createEndpoint(tenantA, `${healthy.url}/a`, {
          rateLimitPerSecond: 5,
        });
        const delivery = await orphanDelivery(tenantA, endpoint.id);
        // Other attempts to the endpoint are in flight: all of its slots are leased.
        const others = [];
        for (let i = 0; i < LIMIT; i++) {
          others.push(await limiter.tryAcquire(endpoint.id, LIMIT, 60_000));
        }

        // The job is back from waiting for its rate-limit slot, holding a token:
        // reserved at the endpoint's rate (5), and the slot has come.
        const reservation = { rate: 5, until: Date.now() };
        await worker.get(DeliveryQueue).enqueue([
          {
            deliveryId: delivery.id,
            attemptNumber: 1,
            rateLimitReservation: reservation,
          },
        ]);
        await waitUntilDelayed(1);

        const job = await queue.getJob(
          deliveryJobId({ deliveryId: delivery.id, attemptNumber: 1 }),
        );
        expect(job?.data.rateLimitReservation).toEqual(reservation);
        expect(takes()).toBe(0);
        expect(healthy.requests).toHaveLength(0);

        for (const lease of others) await limiter.release(endpoint.id, lease!);
        await waitForSucceeded(endpoint.id, 1);
        expect(takes()).toBe(0); // it sent with the token it already had
        expect(healthy.requests).toHaveLength(1);
      });
    });

    it('a job told to wait for a rate-limit token holds no slot while it waits', async () => {
      const endpoint = await createEndpoint(tenantA, `${healthy.url}/a`, {
        rateLimitPerSecond: 1,
      });
      await bucket.take(`${endpoint.id}:1`, 1); // the bucket (keyed by id and rate) is empty: the next send must wait
      await sendEvent(tenantA);

      // The job took a slot, asked for a token, was told to wait, and was parked...
      await waitUntilDelayed(1);
      // ...and gave the slot back first: nobody else could use it for the wait.
      expect(await leasesHeld(endpoint.id)).toBe(0);

      await waitFor(async () => healthy.requests.length === 1);
      await waitForSucceeded(endpoint.id, 1);
      expect(await leasesHeld(endpoint.id)).toBe(0);
    });
  });

  describe('giving the slot back', () => {
    it('as soon as the send is over, before the attempt is recorded', async () => {
      const endpoint = await createEndpoint(tenantA, `${healthy.url}/a`);
      const delivery = await orphanDelivery(tenantA, endpoint.id);
      // The delivery's row is locked, so recording its attempt has to wait.
      const lock = await holdTransaction(api.prisma, (tx) =>
        tx.delivery.update({
          where: { id: delivery.id },
          data: { lastError: 'locked by the test' },
        }),
      );

      const running = attempts.attempt(delivery.id, 1);
      try {
        await waitForBlockedQuery(api.prisma); // sent, and stuck recording it
        expect(healthy.requests).toHaveLength(1);
        // A slow database doesn't keep the endpoint's next attempt waiting.
        expect(await leasesHeld(endpoint.id)).toBe(0);
      } finally {
        lock.commit();
        await lock.done;
      }
      expect(await running).toBe('succeeded');
    });
  });

  describe('when Redis fails', () => {
    /** The outcome of an attempt that threw: nothing was sent and nothing was recorded. */
    const expectNothingHappened = async (deliveryId: string) => {
      expect(healthy.requests).toHaveLength(0);
      expect(await api.prisma.deliveryAttempt.count()).toBe(0);
      expect(
        await api.prisma.delivery.findUniqueOrThrow({
          where: { id: deliveryId },
        }),
      ).toMatchObject({ status: 'PENDING', attemptCount: 0 });
    };

    it('fails the job instead of sending when a slot cannot be requested, as the token bucket does', async () => {
      const endpoint = await createEndpoint(tenantA, `${healthy.url}/a`, {
        rateLimitPerSecond: 5,
      });

      // The token bucket's error today: it propagates, so BullMQ retries the job.
      const delivery = await orphanDelivery(tenantA, endpoint.id);
      const restoreBucket = failing(bucket, 'take');
      try {
        await expect(attempts.attempt(delivery.id, 1)).rejects.toThrow(
          'redis is down',
        );
      } finally {
        restoreBucket();
      }
      await expectNothingHappened(delivery.id);

      // The slot request does the same.
      const restoreLimiter = failing(limiter, 'tryAcquire');
      try {
        await expect(attempts.attempt(delivery.id, 1)).rejects.toThrow(
          'redis is down',
        );
      } finally {
        restoreLimiter();
      }
      await expectNothingHappened(delivery.id);
    });

    it('gives the slot back when the token bucket fails after the slot was taken', async () => {
      const endpoint = await createEndpoint(tenantA, `${healthy.url}/a`, {
        rateLimitPerSecond: 5,
      });
      const delivery = await orphanDelivery(tenantA, endpoint.id);

      const restore = failing(bucket, 'take');
      try {
        await expect(attempts.attempt(delivery.id, 1)).rejects.toThrow(
          'redis is down',
        );
      } finally {
        restore();
      }

      expect(await leasesHeld(endpoint.id)).toBe(0);
    });

    it('does not fail the job when a slot cannot be given back: the lease expires by itself', async () => {
      const endpoint = await createEndpoint(tenantA, `${healthy.url}/a`);
      const delivery = await orphanDelivery(tenantA, endpoint.id);

      const restore = failing(limiter, 'release');
      try {
        expect(await attempts.attempt(delivery.id, 1)).toBe('succeeded');
      } finally {
        restore();
      }

      expect(healthy.requests).toHaveLength(1);
      expect(
        await api.prisma.deliveryAttempt.findMany({
          where: { deliveryId: delivery.id },
        }),
      ).toMatchObject([{ attemptNumber: 1, outcome: 'SUCCESS' }]);
      // The lease is still there, and runs out a few seconds after the longest a send can take.
      expect(await leasesHeld(endpoint.id)).toBe(1);
      const ttl = await redis.pttl(`hookrelay:inflight:${endpoint.id}`);
      expect(ttl).toBeGreaterThan(TIMEOUT_MS);
      expect(ttl).toBeLessThanOrEqual(TIMEOUT_MS + LEASE_MARGIN_MS);
    });
  });
});
