import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { TestingModule } from '@nestjs/testing';
import { Reconciler } from '../src/delivery/reconciler.js';
import { ReplayMissedService } from '../src/events/replay-missed.service.js';
import { DELIVERY_QUEUE } from '../src/queue/queue.constants.js';
import { configWith } from './helpers/config-override.js';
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

/** Before anything these tests create. */
const SINCE = '2020-01-01T00:00:00Z';

/** POST /v1/endpoints/:id/replay, with the real worker delivering. */
describe('Replaying everything an endpoint missed', () => {
  let api: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  let replayer: ReplayMissedService;
  let applicationId: string;
  let auth: { Authorization: string };
  /** While true, the receiver refuses events whose payload says `fail`. */
  let broken: boolean;

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    api = await createTestApp();
    // An endpoint that keeps failing here must not be disabled under the test.
    worker = await createTestWorker((b) =>
      b
        .overrideProvider(ConfigService)
        .useValue(configWith({ ENDPOINT_DISABLE_THRESHOLD: '1000' })),
    );
    replayer = api.app.get(ReplayMissedService);
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    broken = true;
    receiver.reset();
    receiver.respondWith(({ rawBody }) => ({
      status: broken && JSON.parse(rawBody).data.fail ? 400 : 200,
    }));
    const application = await createApplication(api);
    applicationId = application.id;
    auth = appAuth(application.apiKey);
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await receiver.close();
    await flushTestRedis();
  });

  const createEndpoint = async (
    body: Record<string, unknown> = {},
    headers = auth,
  ) =>
    (
      await api
        .http()
        .post('/v1/endpoints')
        .set(headers)
        .send({ url: `${receiver.url}/hook`, ...body })
        .expect(201)
    ).body as { id: string };

  const setEnabled = (endpointId: string, enabled: boolean) =>
    api
      .http()
      .patch(`/v1/endpoints/${endpointId}`)
      .set(auth)
      .send({ enabled })
      .expect(200);

  const send = async (eventType = 'order.paid', payload: object = {}) =>
    (
      await api
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType, payload })
        .expect(202)
    ).body as { id: string };

  /** `minutes` before now (recent, so that no retention run can take it). */
  const minutesAgo = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000);

  /**
   * Events put straight into the database, so no endpoint has a delivery of
   * them, as if it had been disabled. `createdAt` says when each one arrived;
   * by default they are a millisecond apart, in this order.
   */
  const seed = async (
    eventTypes: string[],
    createdAt = (i: number) => new Date(minutesAgo(10).getTime() + i),
  ) => {
    const events = [];
    for (const [i, eventType] of eventTypes.entries()) {
      events.push(
        await api.prisma.event.create({
          data: {
            applicationId,
            eventType,
            payload: {},
            createdAt: createdAt(i),
          },
        }),
      );
    }
    return events;
  };

  const replay = (endpointId: string, body: object = { since: SINCE }) =>
    api.http().post(`/v1/endpoints/${endpointId}/replay`).set(auth).send(body);

  /** One call with a small batch, to page through a handful of events. */
  const replayBatch = (endpointId: string, size: number, cursor?: string) =>
    replayer.replayMissed(
      applicationId,
      endpointId,
      { since: new Date(SINCE), cursor },
      size,
    );

  /** Waits until the worker has finished every delivery. */
  const allSettled = () =>
    waitFor(
      async () =>
        (await api.prisma.delivery.count({ where: { status: 'PENDING' } })) ===
        0,
    );

  /** The ids of the events the receiver has been sent. */
  const receivedIds = () =>
    receiver.requests.map((r) => r.headers['webhook-id']).sort();

  const idsOf = (events: { id: string }[]) => events.map((e) => e.id).sort();

  /** How many deliveries the endpoint has of each of these events. */
  const deliveriesPerEvent = async (
    endpointId: string,
    events: { id: string }[],
  ) => {
    const rows = await api.prisma.delivery.findMany({ where: { endpointId } });
    return events.map((e) => rows.filter((d) => d.eventId === e.id).length);
  };

  describe('which events', () => {
    it('delivers the events that arrived while the endpoint was disabled', async () => {
      const endpoint = await createEndpoint();
      await setEnabled(endpoint.id, false);
      const events = [await send(), await send(), await send()];
      await setEnabled(endpoint.id, true);
      // The per-event replay can't help: there is no failed delivery to replay.
      const perEvent = await api
        .http()
        .post(`/v1/events/${events[0].id}/replay`)
        .set(auth)
        .expect(202);
      expect(perEvent.body.data).toEqual([]);

      const res = await replay(endpoint.id).expect(202);

      expect(res.body).toEqual({ replayed: 3, nextCursor: null });
      await allSettled();
      expect(receivedIds()).toEqual(idsOf(events));
      const deliveries = await api.prisma.delivery.findMany();
      expect(deliveries.map((d) => [d.status, d.isReplay])).toEqual(
        Array(3).fill(['SUCCEEDED', true]),
      );
    });

    it('replays an event whose latest delivery failed, and no other', async () => {
      const endpoint = await createEndpoint();
      const replayOne = (eventId: string) =>
        api
          .http()
          .post(`/v1/events/${eventId}/endpoints/${endpoint.id}/replay`)
          .set(auth)
          .expect(202);
      const delivered = await send();
      const failed = await send('order.paid', { fail: true });
      const failedThenDelivered = await send('order.paid', { fail: true });
      await allSettled();
      broken = false;
      await replayOne(failedThenDelivered.id);
      const deliveredThenFailed = await send('order.paid', { fail: true });
      await allSettled();
      broken = true;
      await replayOne(deliveredThenFailed.id);
      await allSettled();
      // Still in progress: a delivery that is due in a minute.
      const [waiting] = await seed(['order.paid']);
      await api.prisma.delivery.create({
        data: {
          eventId: waiting.id,
          endpointId: endpoint.id,
          nextAttemptAt: new Date(Date.now() + 60_000),
        },
      });
      broken = false;
      receiver.requests.length = 0;

      const res = await replay(endpoint.id).expect(202);

      expect(res.body).toEqual({ replayed: 2, nextCursor: null });
      await waitFor(async () => receiver.requests.length === 2);
      expect(receivedIds()).toEqual(idsOf([failed, deliveredThenFailed]));
      expect(
        await deliveriesPerEvent(endpoint.id, [
          delivered,
          failed,
          failedThenDelivered,
          deliveredThenFailed,
          waiting,
        ]),
      ).toEqual([1, 2, 2, 3, 1]);
    });

    it('skips the types the endpoint does not subscribe to, and every test event', async () => {
      const endpoint = await createEndpoint({
        eventTypes: ['order.paid', 'hookrelay.test'],
      });
      const other = await createEndpoint({ eventTypes: ['nothing.sent'] });
      const sendTest = (endpointId: string) =>
        api
          .http()
          .post(`/v1/endpoints/${endpointId}/test`)
          .set(auth)
          .expect(202);
      // A test event of this endpoint that failed, and one of another endpoint.
      receiver.respondWith({ status: 400 });
      await sendTest(endpoint.id);
      await allSettled();
      receiver.respondWith({ status: 200 });
      await sendTest(other.id);
      await allSettled();
      const [paid, , lookalike] = await seed([
        'order.paid',
        'order.refunded',
        'hookrelay.test', // a real event with a test event's type name
      ]);
      receiver.requests.length = 0;

      const res = await replay(endpoint.id).expect(202);

      expect(res.body).toEqual({ replayed: 2, nextCursor: null });
      await allSettled();
      expect(receivedIds()).toEqual(idsOf([paid, lookalike]));
    });

    it("looks only at this application's events", async () => {
      const endpoint = await createEndpoint();
      const other = await createApplication(api, 'Other');
      await api.prisma.event.create({
        data: { applicationId: other.id, eventType: 'x', payload: {} },
      });

      const res = await replay(endpoint.id).expect(202);

      expect(res.body).toEqual({ replayed: 0, nextCursor: null });
    });

    it('starts at `since`, which may be long before the endpoint existed (a backfill)', async () => {
      const events = await seed(['a', 'b', 'c'], (i) => minutesAgo(30 - i));
      const endpoint = await createEndpoint(); // after all three
      // The second event's time, written with a zone five hours ahead of UTC.
      const since = new Date(events[1].createdAt.getTime() + 5 * 3_600_000)
        .toISOString()
        .replace('Z', '+05:00');

      const res = await replay(endpoint.id, { since }).expect(202);

      expect(res.body).toEqual({ replayed: 2, nextCursor: null });
      await allSettled();
      expect(receivedIds()).toEqual(idsOf([events[1], events[2]]));
    });
  });

  describe('one batch per call', () => {
    it('looks at a batch of events, whatever their type, and says where to go on', async () => {
      const endpoint = await createEndpoint({ eventTypes: ['order.paid'] });
      const events = await seed([
        'order.paid',
        'order.paid',
        'user.created',
        'user.created',
        'order.paid',
      ]);

      const first = await replayBatch(endpoint.id, 2);
      const second = await replayBatch(endpoint.id, 2, first.nextCursor!);
      const third = await replayBatch(endpoint.id, 2, second.nextCursor!);

      // The second batch held nothing to replay, and still led on to the third.
      expect([first.replayed, second.replayed, third.replayed]).toEqual([
        2, 0, 1,
      ]);
      expect(third.nextCursor).toBeNull();
      await allSettled();
      expect(receivedIds()).toEqual(idsOf([events[0], events[1], events[4]]));
    });

    it('neither skips nor repeats events of the same millisecond at a batch border', async () => {
      const endpoint = await createEndpoint();
      const at = minutesAgo(10);
      const events = await seed(['a', 'b', 'c', 'd', 'e'], () => at);

      const counts: number[] = [];
      let cursor: string | undefined;
      do {
        const batch = await replayBatch(endpoint.id, 2, cursor);
        counts.push(batch.replayed);
        cursor = batch.nextCursor ?? undefined;
      } while (cursor && counts.length < 10);

      expect(counts).toEqual([2, 2, 1]);
      expect(await deliveriesPerEvent(endpoint.id, events)).toEqual([
        1, 1, 1, 1, 1,
      ]);
    });

    it('comes to an end even when every replay fails again at once', async () => {
      const endpoint = await createEndpoint();
      const events = [];
      for (let i = 0; i < 3; i++) {
        events.push(await send('order.paid', { fail: true }));
      }
      await allSettled();

      let calls = 0;
      let cursor: string | undefined;
      do {
        const batch = await replayBatch(endpoint.id, 2, cursor);
        cursor = batch.nextCursor ?? undefined;
        calls++;
        await allSettled(); // failed again before the next call
      } while (cursor && calls < 10);

      expect(calls).toBe(2);
      expect(await deliveriesPerEvent(endpoint.id, events)).toEqual([2, 2, 2]);
      // Without the cursor they would all be picked up again.
      expect((await replayBatch(endpoint.id, 10)).replayed).toBe(3);
    });
  });

  describe('when something else happens at the same time', () => {
    it('does not send twice when two calls run at once', async () => {
      const endpoint = await createEndpoint();
      const events = await seed(['a', 'b', 'c']);
      // Holds back every insert into deliveries, so both calls are under way
      // together whichever starts first.
      const holder = await holdTransaction(api.prisma, (tx) =>
        tx.$executeRawUnsafe('LOCK TABLE deliveries IN EXCLUSIVE MODE'),
      );
      const calls = Promise.all([replay(endpoint.id), replay(endpoint.id)]);
      try {
        await waitForBlockedQuery(api.prisma, 2);
      } finally {
        holder.commit();
      }
      await holder.done;

      const responses = await calls;
      expect(responses.map((r) => r.body.replayed).sort()).toEqual([0, 3]);
      expect(await deliveriesPerEvent(endpoint.id, events)).toEqual([1, 1, 1]);
    });

    it('does not wait for the retention purge: an event it is deleting is left out', async () => {
      const endpoint = await createEndpoint();
      const [doomed, kept] = await seed(['a', 'b']);
      // What the purge does to an old event, not committed yet.
      const purge = await holdTransaction(api.prisma, (tx) =>
        tx.event.delete({ where: { id: doomed.id } }),
      );
      try {
        const res = await replay(endpoint.id).expect(202); // the delete is still open
        expect(res.body).toEqual({ replayed: 1, nextCursor: null });
      } finally {
        purge.commit();
      }
      await purge.done;
      await allSettled();
      expect(receivedIds()).toEqual([kept.id]);
    });

    it('answers 404 when the endpoint is deleted meanwhile', async () => {
      const endpoint = await createEndpoint();
      await seed(['a']);
      const deletion = await holdTransaction(api.prisma, (tx) =>
        tx.endpoint.delete({ where: { id: endpoint.id } }),
      );
      const replaying = replay(endpoint.id).then((res) => res);
      try {
        await waitForBlockedQuery(api.prisma);
      } finally {
        deletion.commit();
      }
      await deletion.done;

      expect((await replaying).status).toBe(404);
      expect(await api.prisma.delivery.count()).toBe(0);
    });

    it('does not hold up ingestion for the endpoint while it runs', async () => {
      const endpoint = await createEndpoint();
      await seed(['a']);
      // Only a replay's INSERT waits for an advisory lock the test holds, so
      // the replay stops half-way, holding its lock on the endpoint.
      await api.prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION hold_replay() RETURNS trigger AS $$
        BEGIN PERFORM pg_advisory_xact_lock(127); RETURN NEW; END $$ LANGUAGE plpgsql`);
      await api.prisma.$executeRawUnsafe(`
        CREATE OR REPLACE TRIGGER hold_replay BEFORE INSERT ON deliveries
        FOR EACH ROW WHEN (NEW.is_replay) EXECUTE FUNCTION hold_replay()`);
      try {
        const holder = await holdTransaction(
          api.prisma,
          (tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(127)`,
        );
        const replaying = replay(endpoint.id).then((res) => res);
        try {
          await waitForBlockedQuery(api.prisma);
          await send(); // 202 at once, with a delivery to the same endpoint
        } finally {
          holder.commit();
        }
        await holder.done;
        expect((await replaying).status).toBe(202);
      } finally {
        await api.prisma.$executeRawUnsafe(
          'DROP TRIGGER IF EXISTS hold_replay ON deliveries',
        );
        await api.prisma.$executeRawUnsafe(
          'DROP FUNCTION IF EXISTS hold_replay()',
        );
      }
    });

    it('answers 202 when Redis is down, and the reconciler delivers', async () => {
      const down = await createTestApp((b) =>
        b.overrideProvider(getQueueToken(DELIVERY_QUEUE)).useValue({
          addBulk: () => Promise.reject(new Error('Connection is closed.')),
          close: () => Promise.resolve(),
        }),
      );
      try {
        const endpoint = await createEndpoint();
        const events = await seed(['a', 'b']);

        const res = await down
          .http()
          .post(`/v1/endpoints/${endpoint.id}/replay`)
          .set(auth)
          .send({ since: SINCE })
          .expect(202);

        expect(res.body).toEqual({ replayed: 2, nextCursor: null });
        // Two minutes on, the reconciler finds them overdue and without a job.
        const later = new Date(Date.now() + 120_000);
        expect(await worker.get(Reconciler).reconcile(later)).toBe(2);
        await allSettled();
        expect(receivedIds()).toEqual(idsOf(events));
      } finally {
        await down.app.close();
      }
    });
  });

  describe('refusals', () => {
    it("answers 404 for an endpoint that isn't this application's", async () => {
      const other = appAuth((await createApplication(api, 'Other')).apiKey);
      const theirs = await createEndpoint({}, other);
      await seed(['a']);

      for (const id of [theirs.id, 'no-such-endpoint']) {
        const res = await replay(id).expect(404);
        expect(res.body.message).toBe('Endpoint not found');
      }
      expect(await api.prisma.delivery.count()).toBe(0);
    });

    it('answers 409 for a disabled endpoint', async () => {
      const endpoint = await createEndpoint();
      await seed(['a']);
      await setEnabled(endpoint.id, false);

      const res = await replay(endpoint.id).expect(409);

      expect(res.body.message).toBe('Endpoint is disabled; re-enable it first');
      expect(await api.prisma.delivery.count()).toBe(0);
    });

    it('says how `since` should look when it has no zone', async () => {
      const endpoint = await createEndpoint();

      const res = await replay(endpoint.id, {
        since: '2026-12-24T10:00:00',
      }).expect(400);

      expect(res.body.message).toEqual([
        'since must be an ISO 8601 date and time with a zone, such as 2026-12-24T10:00:00Z or 2026-12-24T15:00:00+05:00',
      ]);
    });

    it.each([
      ['no body', undefined],
      ['no since', {}],
      ['a date without a time', { since: '2026-12-24' }],
      ['a day that does not exist', { since: '2026-02-30T10:00:00Z' }],
      ['a since that is a number', { since: 1_790_000_000_000 }],
      ['a null cursor', { since: SINCE, cursor: null }],
      ['an empty cursor', { since: SINCE, cursor: '' }],
      ['a made-up cursor', { since: SINCE, cursor: 'nope' }],
      ['an unknown field', { since: SINCE, limit: 10 }],
    ])('answers 400 for %s', async (_label, body) => {
      const endpoint = await createEndpoint();
      await seed(['a']);

      await api
        .http()
        .post(`/v1/endpoints/${endpoint.id}/replay`)
        .set(auth)
        .send(body)
        .expect(400);

      expect(await api.prisma.delivery.count()).toBe(0);
    });
  });

  it('lists its answers in the OpenAPI document', async () => {
    const { body } = await api.http().get('/docs-json').expect(200);

    const { responses } = body.paths['/v1/endpoints/{id}/replay'].post;
    expect(Object.keys(responses).sort()).toEqual([
      '202',
      '400',
      '401',
      '404',
      '409',
    ]);
  });
});
