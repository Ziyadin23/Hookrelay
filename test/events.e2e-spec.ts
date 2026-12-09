import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { validateEnv } from '../src/config/env.validation.js';
import { REDIS } from '../src/redis/redis.module.js';
import * as queueConstants from '../src/queue/queue.constants.js';
import {
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { CuttableProxy } from './helpers/cuttable-proxy.js';
import { flushTestRedis } from './helpers/test-redis.js';
import { TEST_ENV } from './test-env.js';
import { waitFor } from './helpers/wait-for.js';

/** Ingestion only: no worker runs here, so nothing is actually delivered. */
describe('Events (ingestion)', () => {
  let ctx: TestContext;
  let auth: { Authorization: string };

  beforeAll(async () => {
    await flushTestRedis();
    ctx = await createTestApp();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    auth = appAuth((await createApplication(ctx)).apiKey);
  });
  afterAll(async () => {
    await ctx.app.close();
    await flushTestRedis();
  });

  const event = { eventType: 'order.paid', payload: { orderId: 42 } };

  const postEvent = (
    body: object = event,
    headers: Record<string, string> = {},
  ) => ctx.http().post('/v1/events').set(auth).set(headers).send(body);

  const createEndpoint = async (body: Record<string, unknown> = {}) =>
    (
      await ctx
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: 'https://example.com/hook', ...body })
        .expect(201)
    ).body as { id: string };

  describe('POST /v1/events', () => {
    it('stores the event and answers 202 Accepted right away', async () => {
      const res = await postEvent().expect(202);
      expect(res.body).toEqual({
        id: expect.any(String),
        eventType: 'order.paid',
        payload: { orderId: 42 },
        createdAt: expect.any(String),
      });
      expect(await ctx.prisma.event.count()).toBe(1);
    });

    it('requires an API key', async () => {
      await ctx.http().post('/v1/events').send(event).expect(401);
    });

    it.each([
      ['missing eventType', { payload: {} }],
      ['bad eventType', { eventType: 'has spaces', payload: {} }],
      ['missing payload', { eventType: 'a.b' }],
      ['array payload', { eventType: 'a.b', payload: [1, 2] }],
      ['string payload', { eventType: 'a.b', payload: 'hello' }],
      ['unknown field', { ...event, endpointId: 'x' }],
    ])('rejects %s with 400', async (_label, body) => {
      await postEvent(body).expect(400);
      expect(await ctx.prisma.event.count()).toBe(0);
    });

    it('accepts nested payloads as-is (they are not validated or stripped)', async () => {
      const payload = {
        order: { id: 1, lines: [{ sku: 'a', qty: 2 }] },
        note: null,
      };
      const res = await postEvent({ eventType: 'a.b', payload }).expect(202);
      expect(res.body.payload).toEqual(payload);
    });

    it('accepts a 200 KB payload but rejects one over 256 KB with 413', async () => {
      await postEvent({
        eventType: 'a.b',
        payload: { blob: 'x'.repeat(200_000) },
      }).expect(202);
      await postEvent({
        eventType: 'a.b',
        payload: { blob: 'x'.repeat(300_000) },
      }).expect(413);
    });
  });

  describe('fan-out', () => {
    it('creates one PENDING delivery per enabled, subscribed endpoint', async () => {
      const exact = await createEndpoint({ eventTypes: ['order.paid'] });
      const all = await createEndpoint({ eventTypes: [] });
      await createEndpoint({ eventTypes: ['user.created'] }); // other type
      const disabled = await createEndpoint();
      await ctx
        .http()
        .patch(`/v1/endpoints/${disabled.id}`)
        .set(auth)
        .send({ enabled: false });

      const { body } = await postEvent().expect(202);
      const detail = await ctx
        .http()
        .get(`/v1/events/${body.id}`)
        .set(auth)
        .expect(200);

      expect(
        detail.body.deliveries
          .map((d: { endpointId: string }) => d.endpointId)
          .sort(),
      ).toEqual([exact.id, all.id].sort());
      for (const delivery of detail.body.deliveries) {
        expect(delivery).toMatchObject({ status: 'PENDING', attemptCount: 0 });
      }
    });

    it("never delivers to another application's endpoints", async () => {
      const other = appAuth((await createApplication(ctx, 'Other')).apiKey);
      await ctx
        .http()
        .post('/v1/endpoints')
        .set(other)
        .send({ url: 'https://example.com/other' })
        .expect(201);
      await postEvent().expect(202);
      expect(await ctx.prisma.delivery.count()).toBe(0);
    });

    it('stores the event even when no endpoint is subscribed', async () => {
      await postEvent().expect(202);
      expect(await ctx.prisma.event.count()).toBe(1);
      expect(await ctx.prisma.delivery.count()).toBe(0);
    });

    it('enqueues one job per delivery, with deterministic job IDs', async () => {
      await createEndpoint();
      await createEndpoint();
      const { body } = await postEvent().expect(202);
      const deliveries = await ctx.prisma.delivery.findMany({
        where: { eventId: body.id },
      });
      const queue = ctx.app.get(getQueueToken(queueConstants.DELIVERY_QUEUE));
      for (const d of deliveries) {
        const job = await queue.getJob(`${d.id}_1`);
        expect(job?.data).toEqual({ deliveryId: d.id, attemptNumber: 1 });
      }
    });
  });

  describe('Idempotency-Key', () => {
    it('returns the original event (200 + Idempotent-Replayed) for an identical repeat', async () => {
      const first = await postEvent(event, {
        'Idempotency-Key': 'order-42-paid',
      }).expect(202);
      const second = await postEvent(event, {
        'Idempotency-Key': 'order-42-paid',
      }).expect(200);

      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(second.body).toEqual(first.body);
      expect(await ctx.prisma.event.count()).toBe(1);
    });

    it('treats a repeat with reordered payload keys as identical', async () => {
      const first = await postEvent(
        { eventType: 'order.paid', payload: { a: 1, nested: { x: 1, y: 2 } } },
        { 'Idempotency-Key': 'order' },
      ).expect(202);
      const second = await postEvent(
        { payload: { nested: { y: 2, x: 1 }, a: 1 }, eventType: 'order.paid' },
        { 'Idempotency-Key': 'order' },
      ).expect(200);
      expect(second.body.id).toBe(first.body.id);
    });

    it('answers 422 when the key is reused with a different payload', async () => {
      await postEvent(event, { 'Idempotency-Key': 'order-42' }).expect(202);
      const second = await postEvent(
        { eventType: 'order.paid', payload: { orderId: 'different' } },
        { 'Idempotency-Key': 'order-42' },
      ).expect(422);

      expect(second.body.message).toMatch(/different request/);
      expect(second.headers['idempotent-replayed']).toBeUndefined();
      expect(await ctx.prisma.event.count()).toBe(1);
      expect(await ctx.prisma.delivery.count()).toBe(0);
    });

    it('answers 422 when the key is reused with a different event type', async () => {
      await postEvent(event, { 'Idempotency-Key': 'order-42' }).expect(202);
      await postEvent(
        { eventType: 'order.refunded', payload: event.payload },
        { 'Idempotency-Key': 'order-42' },
      ).expect(422);
      expect(await ctx.prisma.event.count()).toBe(1);
    });

    it('does not compare against events stored before fingerprints existed', async () => {
      const first = await postEvent(event, {
        'Idempotency-Key': 'legacy',
      }).expect(202);
      await ctx.prisma.event.update({
        where: { id: first.body.id },
        data: { requestFingerprint: null },
      });
      const second = await postEvent(
        { eventType: 'order.paid', payload: { orderId: 'different' } },
        { 'Idempotency-Key': 'legacy' },
      ).expect(200);
      expect(second.body.id).toBe(first.body.id);
    });

    it('does not fan out again on a repeat', async () => {
      await createEndpoint();
      await postEvent(event, { 'Idempotency-Key': 'k' }).expect(202);
      await postEvent(event, { 'Idempotency-Key': 'k' }).expect(200);
      expect(await ctx.prisma.delivery.count()).toBe(1);
    });

    it('treats different keys, and no key, as different events', async () => {
      await postEvent(event, { 'Idempotency-Key': 'a' }).expect(202);
      await postEvent(event, { 'Idempotency-Key': 'b' }).expect(202);
      await postEvent(event).expect(202);
      await postEvent(event).expect(202);
      expect(await ctx.prisma.event.count()).toBe(4);
    });

    it('scopes keys per application', async () => {
      const other = appAuth((await createApplication(ctx, 'Other')).apiKey);
      await postEvent(event, { 'Idempotency-Key': 'same' }).expect(202);
      await ctx
        .http()
        .post('/v1/events')
        .set(other)
        .set('Idempotency-Key', 'same')
        .send(event)
        .expect(202);
      expect(await ctx.prisma.event.count()).toBe(2);
    });

    it('creates exactly one event when the same key arrives concurrently', async () => {
      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          postEvent(event, { 'Idempotency-Key': 'race' }),
        ),
      );
      const statuses = responses.map((r) => r.status);
      expect(statuses.filter((s) => s === 202)).toHaveLength(1);
      expect(statuses.filter((s) => s === 200)).toHaveLength(9);
      expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
      expect(await ctx.prisma.event.count()).toBe(1);
    });

    it('answers 422 to racing requests that reuse a key with a different body', async () => {
      const other = { eventType: 'order.paid', payload: { orderId: 'other' } };
      const bodies = Array.from({ length: 10 }, (_, i) =>
        i % 2 === 0 ? event : other,
      );
      const responses = await Promise.all(
        bodies.map((body) => postEvent(body, { 'Idempotency-Key': 'race2' })),
      );
      const winner = responses.findIndex((r) => r.status === 202);
      expect(responses.filter((r) => r.status === 202)).toHaveLength(1);
      // Whichever body won, requests with the other body are refused and
      // requests with the same body are replays of the winner.
      responses.forEach((r, i) => {
        if (i === winner) return;
        expect(r.status).toBe(bodies[i] === bodies[winner] ? 200 : 422);
      });
      expect(await ctx.prisma.event.count()).toBe(1);
    });

    it('honours a key for 24 hours only', async () => {
      const first = await postEvent(event, { 'Idempotency-Key': 'old' }).expect(
        202,
      );
      await ctx.prisma.event.update({
        where: { id: first.body.id },
        data: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
      });

      const second = await postEvent(event, {
        'Idempotency-Key': 'old',
      }).expect(202);
      expect(second.body.id).not.toBe(first.body.id);
      const old = await ctx.prisma.event.findUniqueOrThrow({
        where: { id: first.body.id },
      });
      expect(old.idempotencyKey).toBeNull();
    });

    it('rejects a key longer than 255 characters', async () => {
      await postEvent(event, { 'Idempotency-Key': 'k'.repeat(256) }).expect(
        400,
      );
    });
  });

  describe('when Redis is down', () => {
    let downCtx: TestContext;
    beforeAll(async () => {
      downCtx = await createTestApp((b) =>
        b
          .overrideProvider(getQueueToken(queueConstants.DELIVERY_QUEUE))
          .useValue({
            // Like the real client: BullMQ/ioredis hold the command in the
            // offline queue while reconnecting, so it neither resolves nor
            // rejects for minutes. An instant rejection would hide the hang.
            addBulk: () => new Promise(() => undefined),
            close: () => Promise.resolve(),
          }),
      );
    });
    afterAll(() => downCtx.app.close());

    it('still answers 202 quickly; deliveries wait as PENDING for the reconciler', async () => {
      const { apiKey } = await createApplication(downCtx, 'Redis down');
      await downCtx
        .http()
        .post('/v1/endpoints')
        .set(appAuth(apiKey))
        .send({ url: 'https://example.com/hook' })
        .expect(201);

      const startedAt = Date.now();
      await downCtx
        .http()
        .post('/v1/events')
        .set(appAuth(apiKey))
        .send(event)
        .expect(202);
      // The enqueue deadline is 1s; allow slack for a slow CI machine.
      expect(Date.now() - startedAt).toBeLessThan(4000);

      const delivery = await downCtx.prisma.delivery.findFirstOrThrow();
      expect(delivery.status).toBe('PENDING');
      expect(delivery.nextAttemptAt).not.toBeNull();
    });
  });

  describe('when the producer connection to Redis is cut', () => {
    let proxy: CuttableProxy;
    let downCtx: TestContext;
    /** The ioredis client behind each queue; the first is the deliveries queue. */
    let clients: Redis[];
    let producer: Redis;

    beforeAll(async () => {
      // The real BullMQ producer talks to Redis through a proxy we can cut.
      proxy = await CuttableProxy.start(TEST_ENV.REDIS_URL);
      // @nestjs/config reads the environment once, at import, so changing
      // process.env now would do nothing: serve the same settings with only
      // the Redis URL swapped.
      const env = validateEnv({ ...process.env, REDIS_URL: proxy.url });
      const config = { get: (key: keyof typeof env) => env[key] };
      downCtx = await createTestApp((b) =>
        b
          .overrideProvider(ConfigService)
          .useValue(config)
          // Only the producer should go through the proxy. The health client
          // is a stub so its own reconnect loop can't keep the app open.
          .overrideProvider(REDIS)
          .useValue({
            quit: () => Promise.resolve('OK'),
            disconnect: () => undefined,
          } as unknown as Redis),
      );
      // Every queue has its own connection to the proxy. BullMQ wraps the
      // ioredis client in a proxy that passes `status` and `offlineQueue` through.
      const names = [
        queueConstants.DELIVERY_QUEUE,
        ...Object.entries(queueConstants)
          .filter(
            ([key, name]) => key.endsWith('_QUEUE') && typeof name === 'string',
          )
          .map(([, name]) => name as string)
          .filter((name) => name !== queueConstants.DELIVERY_QUEUE),
      ];
      clients = await Promise.all(
        names.map(async (name) => {
          const queue = downCtx.app.get<Queue>(getQueueToken(name));
          await queue.waitUntilReady();
          return (await queue.getBackend().connection
            .client) as unknown as Redis;
        }),
      );
      producer = clients[0];
    });
    afterAll(async () => {
      await downCtx.app.close();
      // Closing a client that is mid-reconnect leaves its retry timer running.
      for (const client of clients) client.disconnect();
      await proxy.cut();
    });

    it('answers 202 quickly and leaves no command waiting in the offline queue', async () => {
      const { apiKey } = await createApplication(downCtx, 'Producer cut');
      await downCtx
        .http()
        .post('/v1/endpoints')
        .set(appAuth(apiKey))
        .send({ url: 'https://example.com/hook' })
        .expect(201);

      await proxy.cut();
      await waitFor(async () => producer.status !== 'ready');

      const startedAt = Date.now();
      await downCtx
        .http()
        .post('/v1/events')
        .set(appAuth(apiKey))
        .send(event)
        .expect(202);
      expect(Date.now() - startedAt).toBeLessThan(4000);

      // A give-up must really give up: a command parked in ioredis's offline
      // queue would sit in memory for minutes and be sent as a burst on reconnect.
      const { offlineQueue } = producer as unknown as {
        offlineQueue: { length: number };
      }; // private in ioredis's types, but it is what we are checking
      expect(offlineQueue.length).toBe(0);

      const delivery = await downCtx.prisma.delivery.findFirstOrThrow();
      expect(delivery.status).toBe('PENDING');
    });
  });

  describe('reading events', () => {
    it('lists newest first, filters by type, and paginates', async () => {
      await postEvent({ eventType: 'a.one', payload: { n: 1 } });
      await postEvent({ eventType: 'b.two', payload: { n: 2 } });
      await postEvent({ eventType: 'a.one', payload: { n: 3 } });

      const all = await ctx
        .http()
        .get('/v1/events')
        .query({ limit: 2 })
        .set(auth)
        .expect(200);
      expect(
        all.body.data.map((e: { payload: { n: number } }) => e.payload.n),
      ).toEqual([3, 2]);
      const rest = await ctx
        .http()
        .get('/v1/events')
        .query({ limit: 2, cursor: all.body.nextCursor })
        .set(auth)
        .expect(200);
      expect(
        rest.body.data.map((e: { payload: { n: number } }) => e.payload.n),
      ).toEqual([1]);

      const filtered = await ctx
        .http()
        .get('/v1/events')
        .query({ eventType: 'a.one' })
        .set(auth)
        .expect(200);
      expect(
        filtered.body.data.map((e: { payload: { n: number } }) => e.payload.n),
      ).toEqual([3, 1]);
    });

    it("hides other applications' events (404)", async () => {
      const other = appAuth((await createApplication(ctx, 'Other')).apiKey);
      const { body } = await postEvent().expect(202);
      await ctx.http().get(`/v1/events/${body.id}`).set(other).expect(404);
      await ctx
        .http()
        .get(`/v1/events/${body.id}/attempts`)
        .set(other)
        .expect(404);
      const list = await ctx.http().get('/v1/events').set(other).expect(200);
      expect(list.body.data).toEqual([]);
    });

    it('returns an empty attempt history before any delivery', async () => {
      const { body } = await postEvent().expect(202);
      const res = await ctx
        .http()
        .get(`/v1/events/${body.id}/attempts`)
        .set(auth)
        .expect(200);
      expect(res.body).toEqual({ data: [] });
    });
  });
});
