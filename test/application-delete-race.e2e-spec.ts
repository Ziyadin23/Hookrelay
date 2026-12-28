import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  DELIVERY_QUEUE,
  DeliveryJobData,
} from '../src/queue/queue.constants.js';
import { holdTransaction, waitForBlockedQuery } from './helpers/pg-locks.js';
import {
  adminAuth,
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { flushTestRedis } from './helpers/test-redis.js';

describe('Deleting an application while it is in use', () => {
  let ctx: TestContext;
  let queue: Queue<DeliveryJobData>;

  beforeAll(async () => {
    await flushTestRedis();
    ctx = await createTestApp();
    queue = ctx.app.get<Queue<DeliveryJobData>>(getQueueToken(DELIVERY_QUEUE));
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    await queue.drain(true);
  });
  afterAll(async () => {
    await ctx.app.close();
    await flushTestRedis();
  });

  const event = { eventType: 'order.paid', payload: { orderId: 42 } };

  /**
   * The API-key guard finds the application, then the request inserts an event
   * that points at it. This test deletes the application in between, so the
   * INSERT trips over the `events_application_id_fkey` foreign key.
   *
   * The gap is made deterministic the way endpoint-delete-race.e2e-spec.ts does
   * it: an uncommitted DELETE keeps the application visible to the guard's
   * SELECT, but the INSERT needs a lock on that row for the foreign key and waits
   * behind the DELETE. Once Postgres reports a blocked query, the request is in
   * the gap, and committing the DELETE makes its foreign key fail.
   */
  describe('while its events are being ingested', () => {
    it('answers 401, like for an unknown API key, and leaves nothing behind', async () => {
      const application = await createApplication(ctx);
      const auth = appAuth(application.apiKey);
      // An endpoint, so the event would also have had a delivery.
      await ctx
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: 'https://example.com/hook' })
        .expect(201);

      const deletion = await holdTransaction(ctx.prisma, (tx) =>
        tx.application.delete({ where: { id: application.id } }),
      );
      // supertest sends lazily: `.then` is what starts the request.
      const posting = ctx
        .http()
        .post('/v1/events')
        .set(auth)
        .send(event)
        .then((res) => res);
      await waitForBlockedQuery(ctx.prisma); // it has authenticated, and waits to insert the event
      deletion.commit();
      await deletion.done;

      const res = await posting;
      expect(res.status).toBe(401);
      // The application and its key are gone, so this is what its key gets now.
      const unknownKey = await ctx
        .http()
        .post('/v1/events')
        .set(auth)
        .send(event)
        .expect(401);
      expect(res.body).toEqual(unknownKey.body);
      expect(await ctx.prisma.event.count()).toBe(0);
      expect(await ctx.prisma.delivery.count()).toBe(0);
      expect(await queue.getJobs()).toEqual([]);
    });
  });

  describe('while a test event is being sent', () => {
    it('answers 401, like for an unknown API key, and leaves nothing behind', async () => {
      const application = await createApplication(ctx);
      const auth = appAuth(application.apiKey);
      const endpoint = (
        await ctx
          .http()
          .post('/v1/endpoints')
          .set(auth)
          .send({ url: 'https://example.com/hook' })
          .expect(201)
      ).body as { id: string };

      const deletion = await holdTransaction(ctx.prisma, (tx) =>
        tx.application.delete({ where: { id: application.id } }),
      );
      const sending = ctx
        .http()
        .post(`/v1/endpoints/${endpoint.id}/test`)
        .set(auth)
        .then((res) => res);
      await waitForBlockedQuery(ctx.prisma); // it has authenticated, and waits to insert the event
      deletion.commit();
      await deletion.done;

      expect((await sending).status).toBe(401);
      expect(await ctx.prisma.event.count()).toBe(0);
      expect(await ctx.prisma.delivery.count()).toBe(0);
      expect(await queue.getJobs()).toEqual([]);
    });
  });

  /**
   * A delete has to wait for the requests of the application that are running.
   * With a steady stream of new ones it would never get its turn, so its key
   * stops working first: no new request gets in.
   */
  describe('while one of its requests is still running', () => {
    it('refuses its key at once, and finishes when that request is done', async () => {
      const application = await createApplication(ctx);
      const auth = appAuth(application.apiKey);
      // An insert that has not committed yet: like any event on its way in, it
      // holds a lock on the application's row (the foreign key).
      const running = await holdTransaction(ctx.prisma, (tx) =>
        tx.event.create({
          data: { applicationId: application.id, ...event },
        }),
      );
      let status: number | undefined;
      // supertest sends lazily: `.then` is what starts the request.
      const deleting = ctx
        .http()
        .delete(`/v1/applications/${application.id}`)
        .set(adminAuth)
        .then((res) => (status = res.status));
      try {
        await waitForBlockedQuery(ctx.prisma); // it waits for the insert
        await ctx.http().post('/v1/events').set(auth).send(event).expect(401);
        expect(status).toBeUndefined();
      } finally {
        running.commit();
      }
      await running.done;

      expect(await deleting).toBe(204);
      expect(await ctx.prisma.application.count()).toBe(0);
      expect(await ctx.prisma.event.count()).toBe(0);
    });
  });

  /**
   * Deleting an application cascades to its endpoints and from each of them to
   * its deliveries. A worker's record() locks a delivery row and then its
   * endpoint row, so the delete deletes the application's deliveries first and
   * the application after: the same order, and no deadlock (see
   * endpoint-delete-race.e2e-spec.ts, which explains the steps). The test plays
   * the worker by hand.
   */
  describe('while a worker records a failure for one of its endpoints', () => {
    it('waits for the worker instead of deadlocking with it', async () => {
      const application = await createApplication(ctx);
      const auth = appAuth(application.apiKey);
      const endpoint = (
        await ctx
          .http()
          .post('/v1/endpoints')
          .set(auth)
          .send({ url: 'https://example.com/hook' })
          .expect(201)
      ).body as { id: string };
      await ctx.http().post('/v1/events').set(auth).send(event).expect(202);
      const delivery = await ctx.prisma.delivery.findFirstOrThrow({
        where: { endpointId: endpoint.id },
      });

      const worker = await holdTransaction(ctx.prisma, (tx) =>
        tx.delivery.update({
          where: { id: delivery.id },
          data: { lastError: 'HTTP 500' },
        }),
      );
      // supertest sends lazily: `.then` is what starts the request.
      const deleting = ctx
        .http()
        .delete(`/v1/applications/${application.id}`)
        .set(adminAuth)
        .then((res) => res);
      try {
        await waitForBlockedQuery(ctx.prisma); // it waits for the delivery row
        // Returns at once: the delete holds neither the endpoint row nor the
        // application row yet.
        await worker.tx.endpoint.update({
          where: { id: endpoint.id },
          data: { consecutiveFailures: { increment: 1 } },
        });
      } finally {
        worker.commit();
      }
      await worker.done;

      expect((await deleting).status).toBe(204);
      expect(await ctx.prisma.application.count()).toBe(0);
      expect(await ctx.prisma.endpoint.count()).toBe(0);
      expect(await ctx.prisma.event.count()).toBe(0);
      expect(await ctx.prisma.delivery.count()).toBe(0);
    });
  });
});
