import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  DELIVERY_QUEUE,
  DeliveryJobData,
} from '../src/queue/queue.constants.js';
import { holdTransaction, waitForBlockedQuery } from './helpers/pg-locks.js';
import {
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { flushTestRedis } from './helpers/test-redis.js';

/**
 * The API-key guard finds the application, then the request inserts an event
 * that points at it. These tests delete the application in between, so the
 * INSERT trips over the `events_application_id_fkey` foreign key.
 *
 * The gap is made deterministic the way endpoint-delete-race.e2e-spec.ts does
 * it: an uncommitted DELETE keeps the application visible to the guard's
 * SELECT, but the INSERT needs a lock on that row for the foreign key and waits
 * behind the DELETE. Once Postgres reports a blocked query, the request is in
 * the gap, and committing the DELETE makes its foreign key fail.
 */
describe('Deleting an application while its events are being ingested', () => {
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
