import { TestingModule } from '@nestjs/testing';
import { Webhook } from 'standardwebhooks';
import { DeliveryAttemptService } from '../src/delivery/delivery-attempt.service.js';
import { MaintenanceProcessor } from '../src/delivery/maintenance.processor.js';
import {
  BATCH_SIZE,
  MAX_BATCHES_PER_TICK,
  Reconciler,
  STUCK_AFTER_MS,
} from '../src/delivery/reconciler.js';
import { DeliveryQueue } from '../src/queue/delivery-queue.js';
import { verifyWebhook } from '../src/signing/signature.js';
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

/** The whole pipeline: API -> Postgres + Redis -> worker -> signed HTTP -> mock receiver. */
describe('Delivery (API + worker + receiver)', () => {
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

  const sendEvent = async (payload: object = { orderId: 42 }) =>
    (
      await api
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType: 'order.paid', payload })
        .expect(202)
    ).body as { id: string; createdAt: string };

  /** Waits until the event's only delivery is finished, then returns it with its attempts. */
  const finishedDelivery = (eventId: string) =>
    waitFor(async () => {
      const d = await api.prisma.delivery.findFirst({
        where: { eventId, status: { not: 'PENDING' } },
        include: { attempts: true },
      });
      return d ?? undefined;
    });

  describe('a healthy receiver', () => {
    it('receives a signed request that both our verifier and the official library accept', async () => {
      const endpoint = await createEndpoint();
      const event = await sendEvent({ orderId: 42 });

      const delivery = await finishedDelivery(event.id);
      expect(delivery.status).toBe('SUCCEEDED');
      expect(receiver.requests).toHaveLength(1);

      const { headers, rawBody, path } = receiver.requests[0];
      expect(path).toBe('/hook');
      expect(headers['content-type']).toBe('application/json');
      expect(headers['user-agent']).toMatch(/^Hookrelay\//);
      expect(headers['webhook-id']).toBe(event.id);

      // Receiver-side verification, two independent ways.
      const parsed = verifyWebhook(endpoint.secret, headers, rawBody);
      expect(
        new Webhook(endpoint.secret).verify(
          rawBody,
          headers as Record<string, string>,
        ),
      ).toEqual(parsed);
      expect(parsed).toEqual({
        id: event.id,
        type: 'order.paid',
        timestamp: event.createdAt,
        data: { orderId: 42 },
      });
    });

    it('records the attempt and exposes it through the API', async () => {
      const endpoint = await createEndpoint();
      receiver.respondWith({ status: 201, body: 'created' });
      const event = await sendEvent();

      const delivery = await finishedDelivery(event.id);
      expect(delivery).toMatchObject({
        status: 'SUCCEEDED',
        attemptCount: 1,
        lastError: null,
        nextAttemptAt: null,
      });
      expect(delivery.completedAt).not.toBeNull();

      const res = await api
        .http()
        .get(`/v1/events/${event.id}/attempts`)
        .set(auth)
        .expect(200);
      expect(res.body.data).toEqual([
        {
          id: expect.any(String),
          deliveryId: delivery.id,
          endpointId: endpoint.id,
          attemptNumber: 1,
          outcome: 'SUCCESS',
          statusCode: 201,
          responseTimeMs: expect.any(Number),
          responseBody: 'created',
          error: null,
          createdAt: expect.any(String),
        },
      ]);
    });

    it('records a response body containing NUL bytes, and sends only once', async () => {
      await createEndpoint();
      receiver.respondWith({ status: 200, body: 'ok\u0000\u0000' });
      const event = await sendEvent();

      const delivery = await finishedDelivery(event.id);
      expect(delivery.status).toBe('SUCCEEDED');
      expect(delivery.attempts).toHaveLength(1);
      expect(delivery.attempts[0].responseBody).toBe('ok��');
      expect(receiver.requests).toHaveLength(1);
    });

    it('fans out to every subscribed endpoint', async () => {
      await createEndpoint({
        url: `${receiver.url}/a`,
        eventTypes: ['order.paid'],
      });
      await createEndpoint({ url: `${receiver.url}/b` });
      await createEndpoint({
        url: `${receiver.url}/c`,
        eventTypes: ['user.created'],
      });

      const event = await sendEvent();
      await waitFor(async () => {
        const done = await api.prisma.delivery.count({
          where: { eventId: event.id, status: 'SUCCEEDED' },
        });
        return done === 2;
      });
      expect(receiver.requests.map((r) => r.path).sort()).toEqual(['/a', '/b']);
    });

    it('signs each endpoint with its own secret', async () => {
      const a = await createEndpoint({ url: `${receiver.url}/a` });
      const b = await createEndpoint({ url: `${receiver.url}/b` });
      await sendEvent();
      await waitFor(async () => receiver.requests.length === 2);

      const toA = receiver.requests.find((r) => r.path === '/a')!;
      const toB = receiver.requests.find((r) => r.path === '/b')!;
      expect(() =>
        verifyWebhook(a.secret, toA.headers, toA.rawBody),
      ).not.toThrow();
      expect(() => verifyWebhook(b.secret, toA.headers, toA.rawBody)).toThrow();
      expect(() =>
        verifyWebhook(b.secret, toB.headers, toB.rawBody),
      ).not.toThrow();
    });
  });

  // Failing receivers (retries, dead-letter, auto-disable) are covered in
  // reliability.e2e-spec.ts.

  describe('crash safety', () => {
    /** A delivery with no job behind it, as if the process died before enqueuing. */
    const orphanDelivery = async (nextAttemptAt: Date) => {
      const endpoint = await createEndpoint();
      const app = await api.prisma.application.findFirstOrThrow();
      const event = await api.prisma.event.create({
        data: {
          applicationId: app.id,
          eventType: 'order.paid',
          payload: { n: 1 },
        },
      });
      return api.prisma.delivery.create({
        data: { eventId: event.id, endpointId: endpoint.id, nextAttemptAt },
      });
    };

    it('records an attempt once even when two workers run it at the same time', async () => {
      const delivery = await orphanDelivery(new Date());
      receiver.respondWith({ status: 200, delayMs: 100 });

      const attempts = worker.get(DeliveryAttemptService);
      const results = await Promise.all([
        attempts.attempt(delivery.id, 1),
        attempts.attempt(delivery.id, 1),
      ]);

      // Both may have sent the request (at-least-once), but only one recorded it.
      expect(results.sort()).toEqual(['duplicate', 'succeeded']);
      expect(await api.prisma.deliveryAttempt.count()).toBe(1);
      const after = await api.prisma.delivery.findUniqueOrThrow({
        where: { id: delivery.id },
      });
      expect(after).toMatchObject({ status: 'SUCCEEDED', attemptCount: 1 });
    });

    it('ignores a stale job for an attempt that already happened', async () => {
      await createEndpoint();
      const event = await sendEvent();
      const delivery = await finishedDelivery(event.id);
      receiver.reset();

      const result = await worker
        .get(DeliveryAttemptService)
        .attempt(delivery.id, 1);
      expect(result).toBe('stale');
      expect(receiver.requests).toHaveLength(0);
      expect(await api.prisma.deliveryAttempt.count()).toBe(1);
    });

    it('ignores a job whose delivery no longer exists', async () => {
      expect(await worker.get(DeliveryAttemptService).attempt('gone', 1)).toBe(
        'not-found',
      );
    });

    it('does not send to an endpoint disabled after the event was accepted', async () => {
      const delivery = await orphanDelivery(new Date());
      await api.prisma.endpoint.update({
        where: { id: delivery.endpointId },
        data: { enabled: false },
      });

      expect(
        await worker.get(DeliveryAttemptService).attempt(delivery.id, 1),
      ).toBe('skipped');
      expect(receiver.requests).toHaveLength(0);
      const after = await api.prisma.delivery.findUniqueOrThrow({
        where: { id: delivery.id },
      });
      expect(after).toMatchObject({
        status: 'FAILED',
        lastError: 'Endpoint disabled',
      });
    });

    it('the reconciler re-enqueues a delivery whose job was lost, and it gets delivered', async () => {
      const lost = await orphanDelivery(
        new Date(Date.now() - STUCK_AFTER_MS - 5_000),
      );
      const recent = await orphanDelivery(new Date()); // may still have a job on its way

      expect(await worker.get(Reconciler).reconcile()).toBe(1);

      const delivered = await waitFor(async () => {
        const d = await api.prisma.delivery.findUniqueOrThrow({
          where: { id: lost.id },
        });
        return d.status === 'SUCCEEDED' ? d : undefined;
      });
      expect(delivered.attemptCount).toBe(1);
      const untouched = await api.prisma.delivery.findUniqueOrThrow({
        where: { id: recent.id },
      });
      expect(untouched.status).toBe('PENDING');
    });

    it('leaves alone an overdue delivery whose job is still in the queue', async () => {
      const waiting = await orphanDelivery(
        new Date(Date.now() - STUCK_AFTER_MS - 5_000),
      );
      // E.g. held back by a rate limit or a long queue: overdue, but not lost.
      await worker
        .get(DeliveryQueue)
        .enqueue([
          { deliveryId: waiting.id, attemptNumber: 1, delayMs: 3_600_000 },
        ]);

      expect(await worker.get(Reconciler).reconcile()).toBe(0);
    });

    it('finds a lost delivery behind a backlog of overdue ones that still have jobs', async () => {
      const longAgo = Date.now() - 10 * 60_000;
      const sample = await orphanDelivery(new Date(longAgo));
      // More overdue-but-queued deliveries than one batch, all older than the lost one.
      const backlog = await api.prisma.delivery.createManyAndReturn({
        data: Array.from({ length: BATCH_SIZE + 10 }, (_, i) => ({
          eventId: sample.eventId,
          endpointId: sample.endpointId,
          nextAttemptAt: new Date(longAgo + i),
        })),
        select: { id: true },
      });
      await worker.get(DeliveryQueue).enqueue(
        [sample, ...backlog].map((d) => ({
          deliveryId: d.id,
          attemptNumber: 1,
          delayMs: 3_600_000,
        })),
      );
      const lost = await api.prisma.delivery.create({
        data: {
          eventId: sample.eventId,
          endpointId: sample.endpointId,
          nextAttemptAt: new Date(Date.now() - STUCK_AFTER_MS - 5_000),
        },
      });

      expect(await worker.get(Reconciler).reconcile()).toBe(1);
      await waitFor(async () => {
        const d = await api.prisma.delivery.findUniqueOrThrow({
          where: { id: lost.id },
        });
        return d.status === 'SUCCEEDED';
      });
      expect(receiver.requests).toHaveLength(1);
    });

    it('a tick that hits its batch limit is continued by the next tick', async () => {
      // The scheduled tick runs reconcile() on the same instance; keep it out of the way.
      const scheduled = worker.get(MaintenanceProcessor).worker;
      await scheduled.pause();
      try {
        const longAgo = Date.now() - 10 * 60_000;
        const sample = await orphanDelivery(new Date(longAgo));
        // Exactly one tick's worth of overdue-but-queued deliveries (counting
        // `sample`), all older than the lost one.
        const backlog = await api.prisma.delivery.createManyAndReturn({
          data: Array.from(
            { length: BATCH_SIZE * MAX_BATCHES_PER_TICK - 1 },
            (_, i) => ({
              eventId: sample.eventId,
              endpointId: sample.endpointId,
              nextAttemptAt: new Date(longAgo + 1 + i),
            }),
          ),
          select: { id: true },
        });
        await worker.get(DeliveryQueue).enqueue(
          [sample, ...backlog].map((d) => ({
            deliveryId: d.id,
            attemptNumber: 1,
            delayMs: 3_600_000,
          })),
        );
        const lost = await api.prisma.delivery.create({
          data: {
            eventId: sample.eventId,
            endpointId: sample.endpointId,
            nextAttemptAt: new Date(Date.now() - STUCK_AFTER_MS - 5_000),
          },
        });

        const reconciler = worker.get(Reconciler);
        expect(await reconciler.reconcile()).toBe(0); // stopped at the limit
        expect(await reconciler.reconcile()).toBe(1); // carried on, found it
        await waitFor(async () => {
          const d = await api.prisma.delivery.findUniqueOrThrow({
            where: { id: lost.id },
          });
          return d.status === 'SUCCEEDED';
        });
      } finally {
        await scheduled.resume();
      }
    }, 60_000);

    it('running the reconciler twice does not deliver twice', async () => {
      const lost = await orphanDelivery(
        new Date(Date.now() - STUCK_AFTER_MS - 5_000),
      );
      receiver.respondWith({ status: 200, delayMs: 200 });
      const reconciler = worker.get(Reconciler);
      await reconciler.reconcile();
      await reconciler.reconcile(); // same job ID: BullMQ ignores it

      await waitFor(async () => {
        const d = await api.prisma.delivery.findUniqueOrThrow({
          where: { id: lost.id },
        });
        return d.status === 'SUCCEEDED';
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(receiver.requests).toHaveLength(1);
      expect(await api.prisma.deliveryAttempt.count()).toBe(1);
    });
  });
});
