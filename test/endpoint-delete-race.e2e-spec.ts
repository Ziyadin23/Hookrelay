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
 * A request reads an application's endpoints, then inserts a delivery for each.
 * These tests delete one of them in between: the delete commits after the
 * request's read but before its INSERT, so the INSERT trips over the
 * `deliveries_endpoint_id_fkey` foreign key.
 *
 * How the gap is made deterministic, without sleeping: an uncommitted DELETE
 * keeps the row visible to the request's plain SELECTs, so the request reads
 * the endpoint as usual. Its INSERT then needs a lock on that row for the
 * foreign key and queues behind the DELETE. Once Postgres reports a blocked
 * query, the request is exactly in the gap, and committing the DELETE makes
 * its foreign key fail.
 *
 * No worker runs here: nothing is delivered, and the jobs just sit in the queue.
 */
describe('Deleting an endpoint while a request is using it', () => {
  let ctx: TestContext;
  let queue: Queue<DeliveryJobData>;
  let auth: { Authorization: string };

  beforeAll(async () => {
    await flushTestRedis();
    ctx = await createTestApp();
    queue = ctx.app.get<Queue<DeliveryJobData>>(getQueueToken(DELIVERY_QUEUE));
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    await queue.drain(true);
    auth = appAuth((await createApplication(ctx)).apiKey);
  });
  afterAll(async () => {
    await ctx.app.close();
    await flushTestRedis();
  });

  const event = { eventType: 'order.paid', payload: { orderId: 42 } };

  const createEndpoint = async () =>
    (
      await ctx
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: 'https://example.com/hook' })
        .expect(201)
    ).body as { id: string };

  const postEvent = (
    headers: Record<string, string> = {},
    body: object = event,
  ) => ctx.http().post('/v1/events').set(auth).set(headers).send(body);

  /**
   * Deletes the endpoint inside a transaction that stays open until `commit()`.
   * While it is open, a request that needs the endpoint's row for a foreign key
   * waits for it.
   */
  const holdEndpointDelete = (endpointId: string) =>
    holdTransaction(ctx.prisma, (tx) =>
      tx.endpoint.delete({ where: { id: endpointId } }),
    );

  /** The delivery each queued job points at. */
  const queuedDeliveryIds = async () =>
    (await queue.getJobs()).map((job) => job.data.deliveryId);

  const statusesOf = (responses: { status: number }[]) =>
    responses.map((r) => r.status).sort((a, b) => a - b);

  describe('POST /v1/events', () => {
    it('accepts the event and delivers it to the endpoints that still exist', async () => {
      const doomed = await createEndpoint();
      const kept = await createEndpoint();

      const deletion = await holdEndpointDelete(doomed.id);
      // supertest sends lazily: `.then` is what starts the request.
      const posting = postEvent().then((res) => res);
      await waitForBlockedQuery(ctx.prisma); // it has read both, and waits to insert for `doomed`
      deletion.commit();
      await deletion.done;

      const res = await posting;
      expect(res.status).toBe(202);
      expect(res.body).toEqual({
        id: expect.any(String),
        eventType: 'order.paid',
        payload: { orderId: 42 },
        createdAt: expect.any(String),
      });
      // The rolled-back first attempt left nothing behind.
      expect(await ctx.prisma.event.count()).toBe(1);
      const deliveries = await ctx.prisma.delivery.findMany();
      expect(deliveries.map((d) => [d.eventId, d.endpointId])).toEqual([
        [res.body.id, kept.id],
      ]);
      // And only the committed delivery has a job.
      expect(await queuedDeliveryIds()).toEqual([deliveries[0].id]);
    });

    describe('with an Idempotency-Key', () => {
      const key = { 'Idempotency-Key': 'order-42-paid' };

      /**
       * Two requests with the same key. The first one loses `doomed` mid-request;
       * the failed run releases the key, and the second request (sent while the
       * first is stuck, so it queues behind the first's uncommitted event) takes
       * it before the first one's retry can.
       */
      const raceForTheKey = async (secondBody: object) => {
        const doomed = await createEndpoint();
        const kept = await createEndpoint();

        const deletion = await holdEndpointDelete(doomed.id);
        const first = postEvent(key).then((res) => res);
        await waitForBlockedQuery(ctx.prisma); // stuck inserting for `doomed`, holding the key
        const second = postEvent(key, secondBody).then((res) => res);
        await waitForBlockedQuery(ctx.prisma, 2); // and the second waits for that key
        deletion.commit();
        await deletion.done;

        return { kept, responses: [await first, await second] };
      };

      it('stores the key with the retried event, so a repeat gets it back without a second fan-out', async () => {
        const doomed = await createEndpoint();
        const kept = await createEndpoint();

        const deletion = await holdEndpointDelete(doomed.id);
        const posting = postEvent(key).then((res) => res);
        await waitForBlockedQuery(ctx.prisma);
        deletion.commit();
        await deletion.done;

        const first = await posting;
        expect(first.status).toBe(202);
        const again = await postEvent(key);
        expect(again.status).toBe(200);
        expect(again.headers['idempotent-replayed']).toBe('true');
        expect(again.body).toEqual(first.body);
        expect(await ctx.prisma.event.count()).toBe(1);
        expect(
          (await ctx.prisma.delivery.findMany()).map((d) => d.endpointId),
        ).toEqual([kept.id]);
      });

      it('answers the request that lost the key during its retry with the event that won it', async () => {
        const { kept, responses } = await raceForTheKey(event);

        // One request created the event and the other got it back; which is which
        // depends on who reaches Postgres first after the rollback.
        expect(statusesOf(responses)).toEqual([200, 202]);
        const created = responses.find((r) => r.status === 202);
        const replayed = responses.find((r) => r.status === 200);
        expect(replayed?.headers['idempotent-replayed']).toBe('true');
        expect(replayed?.body).toEqual(created?.body);
        expect(await ctx.prisma.event.count()).toBe(1);
        const deliveries = await ctx.prisma.delivery.findMany();
        expect(deliveries.map((d) => [d.eventId, d.endpointId])).toEqual([
          [created?.body.id, kept.id],
        ]);
        expect(await queuedDeliveryIds()).toEqual([deliveries[0].id]);
      });

      it('still refuses a different request under that key (422) when it loses the key during its retry', async () => {
        const { responses } = await raceForTheKey({
          eventType: 'order.paid',
          payload: { orderId: 'different' },
        });

        // The request whose body won the key is accepted, the other is refused.
        expect(statusesOf(responses)).toEqual([202, 422]);
        const created = responses.find((r) => r.status === 202);
        expect((await ctx.prisma.event.findMany()).map((e) => e.id)).toEqual([
          created?.body.id,
        ]);
        expect(await ctx.prisma.delivery.count()).toBe(1);
      });
    });
  });

  describe('POST /v1/events/:id/endpoints/:endpointId/replay', () => {
    it('answers 404, like for an endpoint that never existed, and queues nothing', async () => {
      // Replaying also backfills an endpoint added after the event, so no
      // earlier delivery gets in the way.
      const eventId = (await postEvent().expect(202)).body.id;
      const doomed = await createEndpoint();
      const replayPath = (endpointId: string) =>
        `/v1/events/${eventId}/endpoints/${endpointId}/replay`;
      const neverExisted = await ctx
        .http()
        .post(replayPath('no-such-endpoint'))
        .set(auth)
        .expect(404);

      const deletion = await holdEndpointDelete(doomed.id);
      const replaying = ctx
        .http()
        .post(replayPath(doomed.id))
        .set(auth)
        .then((res) => res);
      await waitForBlockedQuery(ctx.prisma); // it has checked the endpoint, and waits to insert the replay
      deletion.commit();
      await deletion.done;

      const res = await replaying;
      expect(res.status).toBe(404);
      expect(res.body).toEqual(neverExisted.body);
      expect(await ctx.prisma.delivery.count()).toBe(0);
      expect(await queuedDeliveryIds()).toEqual([]);
    });
  });

  describe('POST /v1/events/:id/replay', () => {
    it('replays to the failed endpoints that still exist', async () => {
      const doomed = await createEndpoint();
      const kept = await createEndpoint();
      const eventId = (await postEvent().expect(202)).body.id;
      // Both deliveries are dead-lettered, as the worker leaves them after the
      // last retry. The jobs from ingestion are not wanted in the queue below.
      await ctx.prisma.delivery.updateMany({
        data: {
          status: 'FAILED',
          nextAttemptAt: null,
          completedAt: new Date(),
        },
      });
      await queue.drain(true);

      const deletion = await holdEndpointDelete(doomed.id);
      const replaying = ctx
        .http()
        .post(`/v1/events/${eventId}/replay`)
        .set(auth)
        .then((res) => res);
      await waitForBlockedQuery(ctx.prisma); // it has read both, and waits to insert their replays
      deletion.commit();
      await deletion.done;

      const res = await replaying;
      expect(res.status).toBe(202);
      // The deleted endpoint is neither replayed nor reported as "disabled".
      expect(res.body).toEqual({
        data: [
          expect.objectContaining({
            endpointId: kept.id,
            status: 'PENDING',
            isReplay: true,
          }),
        ],
        skippedDisabledEndpointIds: [],
      });
      expect(await queuedDeliveryIds()).toEqual([res.body.data[0].id]);
    });
  });
});
