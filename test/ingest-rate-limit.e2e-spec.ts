import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { TestingModuleBuilder } from '@nestjs/testing';
import { Redis } from 'ioredis';
import * as queueConstants from '../src/queue/queue.constants.js';
import { INGEST_LIMITER_DEADLINE_MS } from '../src/rate-limit/ingest-rate-limiter.js';
import { REDIS } from '../src/redis/redis.module.js';
import { configWith } from './helpers/config-override.js';
import { CuttableProxy } from './helpers/cuttable-proxy.js';
import { offlineQueueLength } from './helpers/offline-queue.js';
import {
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { flushTestRedis } from './helpers/test-redis.js';
import { PATIENT_LIMITER_DEADLINE_MS, TEST_ENV } from './test-env.js';
import { waitFor } from './helpers/wait-for.js';

const event = { eventType: 'order.paid', payload: { orderId: 42 } };

/**
 * The ingestion limit, at 3 per second: small enough to reach in a test. (The
 * test environment turns the limit off for every other suite.)
 */
const LIMIT = 3;
/** So that a busy machine can't turn a 429 into a request that is let through. */
const patient = (builder: TestingModuleBuilder) =>
  builder
    .overrideProvider(INGEST_LIMITER_DEADLINE_MS)
    .useValue(PATIENT_LIMITER_DEADLINE_MS);
const limited = (builder: TestingModuleBuilder) =>
  patient(builder)
    .overrideProvider(ConfigService)
    .useValue(configWith({ INGEST_RATE_LIMIT_PER_SECOND: String(LIMIT) }));

/** Helpers for a test app: applications, and events sent at the same moment. */
function using(ctx: () => TestContext) {
  const newApp = async (name = 'App') =>
    appAuth((await createApplication(ctx(), name)).apiKey);
  const send = (auth: { Authorization: string }, headers = {}) =>
    ctx().http().post('/v1/events').set(auth).set(headers).send(event);
  /**
   * The first requests are slower (query compilation, new connections). A burst
   * test needs its requests to reach the limiter within one refill period, so
   * get that cost out of the way first.
   */
  const warmUp = async () => {
    await send(await newApp('Warm-up')).expect(202);
  };
  /** `count` requests at once, as a runaway client sends them. */
  const sendAtOnce = (auth: { Authorization: string }, count: number) =>
    Promise.all(Array.from({ length: count }, () => send(auth)));
  const statuses = (responses: { status: number }[]) =>
    responses.map((r) => r.status).sort((a, b) => a - b);
  return { newApp, send, sendAtOnce, statuses, warmUp };
}

describe('Ingestion rate limit (POST /v1/events)', () => {
  describe(`with a limit of ${LIMIT} per second`, () => {
    let ctx: TestContext;
    const { newApp, send, sendAtOnce, statuses, warmUp } = using(() => ctx);

    beforeAll(async () => {
      await flushTestRedis();
      ctx = await createTestApp(limited);
      await warmUp();
    });
    beforeEach(() => resetDatabase(ctx.prisma));
    afterAll(async () => {
      await ctx.app.close();
      await flushTestRedis();
    });

    it('answers 429 with a Retry-After once the application has used up its burst', async () => {
      const auth = await newApp('Runaway');

      const responses = await sendAtOnce(auth, 5);

      expect(statuses(responses)).toEqual([202, 202, 202, 429, 429]);
      const refused = responses.filter((r) => r.status === 429);
      for (const res of refused) {
        // A token is at most 1/3 s away; Retry-After is whole seconds, rounded up.
        expect(res.headers['retry-after']).toBe('1');
        expect(res.body).toEqual({
          statusCode: 429,
          error: 'Too Many Requests',
          message: expect.stringMatching(/rate limit/i),
        });
      }
      // A refused event is not stored.
      expect(await ctx.prisma.event.count()).toBe(LIMIT);
    });

    it("leaves another application's limit alone", async () => {
      const runaway = await newApp('Runaway');
      const quiet = await newApp('Quiet');

      expect(statuses(await sendAtOnce(runaway, 5))).toContain(429);

      expect(statuses(await sendAtOnce(quiet, LIMIT))).toEqual([202, 202, 202]);
    });

    it('accepts events again once tokens have refilled', async () => {
      const auth = await newApp();
      expect(statuses(await sendAtOnce(auth, LIMIT + 1))).toContain(429);

      // A refused request takes nothing, so polling doesn't slow the refill.
      const accepted = await waitFor(async () => {
        const res = await send(auth);
        return res.status === 202 ? res : null;
      });
      expect(accepted.body.eventType).toBe('order.paid');
    });

    it('counts a repeat with the same Idempotency-Key like any other request', async () => {
      const auth = await newApp();

      const responses = await Promise.all(
        Array.from({ length: LIMIT + 1 }, () =>
          send(auth, { 'Idempotency-Key': 'order-42-paid' }),
        ),
      );

      // Three get through: one creates the event, two get it back. The fourth
      // is refused, although a replay costs far less than a new event.
      expect(statuses(responses)).toEqual([200, 200, 202, 429]);
    });

    it('counts a test event to an endpoint like any other event', async () => {
      const auth = await newApp();
      const endpoint = (
        await ctx
          .http()
          .post('/v1/endpoints')
          .set(auth)
          .send({ url: 'https://example.com/hook' })
          .expect(201)
      ).body as { id: string };
      const sendTest = () =>
        ctx.http().post(`/v1/endpoints/${endpoint.id}/test`).set(auth);

      // One bucket for both routes: two of each, and only three get through.
      const responses = await Promise.all([
        sendTest(),
        sendTest(),
        send(auth),
        send(auth),
      ]);

      expect(statuses(responses)).toEqual([202, 202, 202, 429]);
      expect(await ctx.prisma.event.count()).toBe(LIMIT);
    });

    it('does not count requests that fail authentication', async () => {
      const auth = await newApp();
      const stranger = appAuth(`hr_${'x'.repeat(43)}`); // well formed, unknown

      const strangers = await sendAtOnce(stranger, 10);
      expect(statuses(strangers)).toEqual(Array(10).fill(401));

      // Nobody could use up this application's tokens without its key.
      expect(statuses(await sendAtOnce(auth, LIMIT))).toEqual([202, 202, 202]);
    });

    it('limits only what creates an event: reading and replaying stay available', async () => {
      const auth = await newApp();
      const responses = await sendAtOnce(auth, 5);
      const { id } = responses.find((r) => r.status === 202)!.body;
      expect(statuses(responses)).toContain(429);

      await ctx.http().get('/v1/events').set(auth).expect(200);
      await ctx.http().get(`/v1/events/${id}`).set(auth).expect(200);
      await ctx.http().post(`/v1/events/${id}/replay`).set(auth).expect(202);
    });

    it('documents the 429 and its Retry-After header in the OpenAPI spec', async () => {
      const { body } = await ctx.http().get('/docs-json').expect(200);

      const { responses } = body.paths['/v1/events'].post;
      // Adding a response decorator drops Swagger's default, so the success
      // responses must still be there.
      expect(Object.keys(responses).sort()).toEqual([
        '200',
        '202',
        '400',
        '401',
        '413',
        '422',
        '429',
      ]);
      const tooMany = responses['429'];
      expect(tooMany.description).toMatch(/rate limit/i);
      expect(tooMany.headers['Retry-After'].schema.type).toBe('integer');
    });
  });

  describe('with the limit at 0', () => {
    let ctx: TestContext;
    const { newApp, sendAtOnce, statuses } = using(() => ctx);

    beforeAll(async () => {
      await flushTestRedis();
      ctx = await createTestApp(); // the test environment has it off
    });
    afterAll(async () => {
      await ctx.app.close();
      await flushTestRedis();
    });

    it('throttles nothing and never asks Redis', async () => {
      const auth = await newApp();

      expect(statuses(await sendAtOnce(auth, 20))).toEqual(Array(20).fill(202));

      const redis = ctx.app.get<Redis>(REDIS);
      expect(await redis.keys('hookrelay:ingest:*')).toEqual([]);
    });

    // The suites that expect a 429 give Redis longer. This app is wired as
    // production is.
    it('gives Redis 100 ms to answer before a request is let through', () => {
      expect(ctx.app.get(INGEST_LIMITER_DEADLINE_MS)).toBe(100);
    });
  });

  describe('when Redis is cut', () => {
    let proxy: CuttableProxy;
    let ctx: TestContext;
    let redis: Redis;
    const { newApp, sendAtOnce, statuses, warmUp } = using(() => ctx);

    beforeAll(async () => {
      await flushTestRedis();
      proxy = await CuttableProxy.start(TEST_ENV.REDIS_URL);
      // The limiter's own client is the one to cut. The queues are stubbed so
      // that their connections don't go through the proxy as well (events
      // .e2e-spec.ts covers those): no endpoint exists here, so nothing is
      // enqueued anyway.
      const queues = Object.entries(queueConstants)
        .filter(
          ([key, name]) => key.endsWith('_QUEUE') && typeof name === 'string',
        )
        .map(([, name]) => name as string);
      ctx = await createTestApp((builder) =>
        queues.reduce(
          (b, name) =>
            b.overrideProvider(getQueueToken(name)).useValue({
              addBulk: () => Promise.resolve([]),
              close: () => Promise.resolve(),
            }),
          patient(builder)
            .overrideProvider(ConfigService)
            .useValue(
              configWith({
                REDIS_URL: proxy.url,
                INGEST_RATE_LIMIT_PER_SECOND: String(LIMIT),
              }),
            ),
        ),
      );
      redis = ctx.app.get<Redis>(REDIS);
      await warmUp();
    });
    afterAll(async () => {
      await ctx.app.close();
      await proxy.cut();
      await flushTestRedis();
    });

    it('accepts every event instead of failing, and limits again once Redis is back', async () => {
      const auth = await newApp('Redis cut');
      // The limiter is on, and reached through the proxy: the bucket empties.
      expect(statuses(await sendAtOnce(auth, LIMIT + 1))).toEqual([
        202, 202, 202, 429,
      ]);

      await proxy.cut();
      await waitFor(async () => redis.status !== 'ready');

      // Redis is down: not a 429 (although this bucket is empty) and not a
      // 500, and not slow either.
      const startedAt = Date.now();
      const responses = await sendAtOnce(auth, 2 * LIMIT);
      expect(statuses(responses)).toEqual(Array(2 * LIMIT).fill(202));
      expect(Date.now() - startedAt).toBeLessThan(1500);
      // The limiter's commands were dropped, not parked in the client to be
      // sent late (the bug that #26 fixed for the queue connections).
      expect(offlineQueueLength(redis)).toBe(0);
      // The readiness check shares that client: still 200, and says so.
      await ctx
        .http()
        .get('/health/ready')
        .expect(200, {
          status: 'degraded',
          checks: { database: 'up', redis: 'down' },
        });

      // Redis returns, and with it the limit. (Waiting for the client to be
      // ready also lets the app close it cleanly.)
      await proxy.restore();
      await waitFor(async () => redis.status === 'ready');
      const other = await newApp('Redis back');
      expect(statuses(await sendAtOnce(other, LIMIT + 1))).toEqual([
        202, 202, 202, 429,
      ]);
    });
  });
});
