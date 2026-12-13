import { Agent } from 'undici';
import { DeliveryProcessor } from '../src/delivery/delivery.processor.js';
import {
  TELEGRAM_AGENT,
  WEBHOOK_AGENT,
} from '../src/delivery/webhook-agents.js';
import { HealthController } from '../src/health/health.controller.js';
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

describe('Production readiness', () => {
  describe('request IDs', () => {
    let ctx: TestContext;
    beforeAll(async () => {
      ctx = await createTestApp();
    });
    afterAll(() => ctx.app.close());

    it("echoes the caller's X-Request-Id so a request can be traced across services", async () => {
      const res = await ctx
        .http()
        .get('/health')
        .set('X-Request-Id', 'checkout-7f3a')
        .expect(200);
      expect(res.headers['x-request-id']).toBe('checkout-7f3a');
    });

    it('generates one when the caller sends none', async () => {
      const res = await ctx.http().get('/v1/endpoints').expect(401);
      expect(res.headers['x-request-id']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
    });

    it('replaces an ID that is too long or contains odd characters', async () => {
      for (const bad of ['x'.repeat(129), 'has spaces', 'new\\nline']) {
        const res = await ctx
          .http()
          .get('/health')
          .set('X-Request-Id', bad)
          .expect(200);
        expect(res.headers['x-request-id']).not.toBe(bad);
      }
    });
  });

  describe('OpenAPI', () => {
    let ctx: TestContext;
    beforeAll(async () => {
      ctx = await createTestApp();
    });
    afterAll(() => ctx.app.close());

    it('serves the spec at /docs-json with every route and both auth schemes', async () => {
      const { body } = await ctx.http().get('/docs-json').expect(200);
      expect(body.info.title).toBe('Hookrelay');
      expect(Object.keys(body.components.securitySchemes).sort()).toEqual([
        'admin',
        'app',
      ]);
      expect(Object.keys(body.paths)).toEqual(
        expect.arrayContaining([
          '/v1/applications',
          '/v1/endpoints/{id}/secret/rotate',
          '/v1/events',
          '/v1/events/{id}/replay',
          '/v1/events/{id}/endpoints/{endpointId}/replay',
        ]),
      );
      const createEvent = body.paths['/v1/events'].post;
      expect(createEvent.parameters).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'Idempotency-Key', in: 'header' }),
        ]),
      );
    });

    it('serves the interactive UI at /docs', async () => {
      const res = await ctx.http().get('/docs').expect(200);
      expect(res.text).toContain('swagger-ui');
    });
  });

  describe('graceful shutdown', () => {
    it('the API fails readiness as soon as shutdown starts, so traffic drains away', async () => {
      const ctx = await createTestApp();
      try {
        await ctx.http().get('/health/ready').expect(200);
        ctx.app.get(HealthController).onModuleDestroy(); // first shutdown phase
        const res = await ctx.http().get('/health/ready').expect(503);
        expect(res.body.status).toBe('shutting_down');
        await ctx.http().get('/health').expect(200); // still alive meanwhile
      } finally {
        await ctx.app.close();
      }
    });

    it('a stopping worker finishes and records the delivery it is in the middle of', async () => {
      await flushTestRedis();
      const receiver = await MockReceiver.start();
      const api = await createTestApp();
      const worker = await createTestWorker();
      try {
        await resetDatabase(api.prisma);
        const auth = appAuth((await createApplication(api)).apiKey);
        await api
          .http()
          .post('/v1/endpoints')
          .set(auth)
          .send({ url: `${receiver.url}/slow` })
          .expect(201);
        receiver.respondWith({ status: 200, delayMs: 700 });
        await api
          .http()
          .post('/v1/events')
          .set(auth)
          .send({ eventType: 'a.b', payload: {} })
          .expect(202);

        await waitFor(async () => receiver.requests.length === 1); // request in flight
        await worker.close(); // what SIGTERM triggers

        // close() returned only after the attempt was recorded: nothing was cut off.
        const delivery = await api.prisma.delivery.findFirstOrThrow({
          include: { attempts: true },
        });
        expect(delivery.status).toBe('SUCCEEDED');
        expect(delivery.attempts).toHaveLength(1);
      } finally {
        await api.app.close();
        await receiver.close();
        await flushTestRedis();
      }
    });

    it('closes its HTTP agents, and only after the queue worker has finished its jobs', async () => {
      await flushTestRedis();
      // close() waits for requests in flight but refuses new ones, so closing
      // before the queue worker has drained would fail a send about to start.
      const webhookAgent = new Agent();
      const telegramAgent = new Agent();
      const worker = await createTestWorker((b) =>
        b
          .overrideProvider(WEBHOOK_AGENT)
          .useValue(webhookAgent)
          .overrideProvider(TELEGRAM_AGENT)
          .useValue(telegramAgent),
      );
      const queueWorker = worker.get(DeliveryProcessor).worker;
      const stopQueueWorker = queueWorker.close.bind(queueWorker);
      let closedWhenQueueWorkerStopped: boolean[] = [];
      queueWorker.close = async (force) => {
        await stopQueueWorker(force); // returns once its in-flight jobs are done
        closedWhenQueueWorkerStopped = [
          webhookAgent.closed,
          telegramAgent.closed,
        ];
      };

      await worker.close(); // what SIGTERM triggers
      await flushTestRedis();

      expect(closedWhenQueueWorkerStopped).toEqual([false, false]);
      expect([webhookAgent.closed, telegramAgent.closed]).toEqual([true, true]);
    });
  });
});
