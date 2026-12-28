import { ConfigService } from '@nestjs/config';
import { TestingModule } from '@nestjs/testing';
import { DeliveryProcessor } from '../src/delivery/delivery.processor.js';
import { ENDPOINT_DISABLED_EVENT_TYPE } from '../src/events/subscription.js';
import { deliveryJobId } from '../src/queue/queue.constants.js';
import { verifyWebhook } from '../src/signing/signature.js';
import { configWith } from './helpers/config-override.js';
import { MockReceiver, ReceivedRequest } from './helpers/mock-receiver.js';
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
import { createTestWorker } from './helpers/test-worker.js';
import { waitFor } from './helpers/wait-for.js';
import { FAKE_TELEGRAM_PORT } from './test-env.js';

const FIVE_FAILURES = 'Auto-disabled after 5 consecutive failed deliveries';
const GONE_REASON =
  'Auto-disabled: the receiver answered 410 Gone (it no longer wants these webhooks)';

/** `/broken…` refuses for good, `/gone…` says 410 Gone, the rest accept. */
function answerByPath({ path }: ReceivedRequest) {
  if (path.startsWith('/broken')) return { status: 400 };
  return { status: path.startsWith('/gone') ? 410 : 200 };
}

/**
 * The event Hookrelay sends when it disables an endpoint (ADR 0016), with the
 * real worker. The threshold is 5, as by default.
 */
describe('The event about a disabled endpoint', () => {
  let api: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  let telegram: MockReceiver;
  let applicationId: string;
  let auth: { Authorization: string };
  /** What each finished job returned, by job id. */
  const results = new Map<string, unknown>();

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    telegram = await MockReceiver.start(FAKE_TELEGRAM_PORT);
    api = await createTestApp();
    worker = await createTestWorker((b) =>
      b
        .overrideProvider(ConfigService)
        .useValue(configWith({ ENDPOINT_DISABLE_THRESHOLD: '5' })),
    );
    worker
      .get(DeliveryProcessor)
      .worker.on('completed', (job, result) => results.set(job.id!, result));
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    receiver.reset();
    receiver.respondWith(answerByPath);
    telegram.reset();
    results.clear();
    const application = await createApplication(api);
    applicationId = application.id;
    auth = appAuth(application.apiKey);
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await receiver.close();
    await telegram.close();
    await flushTestRedis();
  });

  const createEndpoint = async (body: Record<string, unknown>, as = auth) =>
    (await api.http().post('/v1/endpoints').set(as).send(body).expect(201))
      .body as { id: string; secret: string };

  /** An endpoint that gets `order.paid`, at this path of the receiver. */
  const orderEndpoint = (path: string, extra: object = {}) =>
    createEndpoint({
      url: `${receiver.url}${path}`,
      eventTypes: ['order.paid'],
      ...extra,
    });

  /** An endpoint that asks for the event about disabled endpoints. */
  const listener = (path = '/alerts', as = auth) =>
    createEndpoint(
      {
        url: `${receiver.url}${path}`,
        eventTypes: [ENDPOINT_DISABLED_EVENT_TYPE],
      },
      as,
    );

  const send = async (eventType = 'order.paid', payload: object = {}) =>
    (
      await api
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType, payload })
        .expect(202)
    ).body as { id: string };

  /** "Replay missed events" for one endpoint, from long before these tests. */
  const replay = (endpointId: string) =>
    api
      .http()
      .post(`/v1/endpoints/${endpointId}/replay`)
      .set(auth)
      .send({ since: '2020-01-01T00:00:00Z' })
      .expect(202);

  /**
   * Until no delivery is waiting. The deliveries of the event about a disabled
   * endpoint appear together with the dead letter that caused it.
   */
  const settled = () =>
    waitFor(
      async () =>
        (await api.prisma.delivery.count({ where: { status: 'PENDING' } })) ===
        0,
    );

  /** The stored events about disabled endpoints, oldest first. */
  const messages = () =>
    api.prisma.event.findMany({
      where: { applicationId, eventType: ENDPOINT_DISABLED_EVENT_TYPE },
      orderBy: { createdAt: 'asc' },
      include: { deliveries: true },
    });

  const requestsTo = (path: string) =>
    receiver.requests.filter((r) => r.path === path);

  /** The bodies this path was sent. */
  const sentTo = (path: string) =>
    requestsTo(path).map(
      (r) =>
        JSON.parse(r.rawBody) as {
          type: string;
          data: Record<string, unknown>;
        },
    );

  /** How the first attempt of this delivery ended (see AttemptResult). */
  const resultOf = (deliveryId: string) =>
    waitFor(async () =>
      results.get(deliveryJobId({ deliveryId, attemptNumber: 1 })),
    );

  const endpointRow = (id: string) =>
    api.prisma.endpoint.findUniqueOrThrow({ where: { id } });

  /** As if this many deliveries in a row had already been dead-lettered. */
  const failuresSoFar = (id: string, consecutiveFailures: number) =>
    api.prisma.endpoint.update({
      where: { id },
      data: { consecutiveFailures },
    });

  /**
   * `/gone…` answers only when the returned function is called, so that a test
   * can take a lock between the request and the record of it.
   */
  const holdAnswer = () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    receiver.respondWith((request) => ({
      ...answerByPath(request),
      after: request.path.startsWith('/gone') ? held : undefined,
    }));
    return release;
  };

  describe('when it is sent', () => {
    it('after five dead letters in a row: signed, delivered and in the attempt log', async () => {
      const broken = await orderEndpoint('/broken?token=s3cret', {
        description: 'Warehouse',
      });
      const alerts = await listener();

      for (let i = 0; i < 4; i++) await send();
      await settled();
      expect(await messages()).toEqual([]); // four are not enough
      await send();
      await waitFor(async () => requestsTo('/alerts').length === 1);
      await settled();

      const [message] = await messages();
      const [request] = requestsTo('/alerts');
      const { disabledAt } = await endpointRow(broken.id);
      expect(
        verifyWebhook(alerts.secret, request.headers, request.rawBody),
      ).toEqual({
        id: message.id,
        type: ENDPOINT_DISABLED_EVENT_TYPE,
        timestamp: message.createdAt.toISOString(),
        data: {
          endpointId: broken.id,
          destination: `${receiver.url}/broken`,
          description: 'Warehouse',
          reason: FIVE_FAILURES,
          disabledAt: disabledAt!.toISOString(),
        },
      });
      // The query string may hold a token, and the message goes elsewhere.
      expect(request.rawBody).not.toContain('s3cret');
      expect(message).toMatchObject({
        isTest: false,
        deliveries: [
          { endpointId: alerts.id, status: 'SUCCEEDED', attemptCount: 1 },
        ],
      });
      const attempts = await api
        .http()
        .get(`/v1/events/${message.id}/attempts`)
        .set(auth)
        .expect(200);
      expect(attempts.body.data).toHaveLength(1);
    });

    it('at once after a 410 Gone', async () => {
      const gone = await orderEndpoint('/gone');
      await listener();

      await send();
      await waitFor(async () => requestsTo('/alerts').length === 1);

      expect(sentTo('/alerts')[0].data).toMatchObject({
        endpointId: gone.id,
        destination: `${receiver.url}/gone`,
        description: null,
        reason: GONE_REASON,
      });
    });

    it('about a Telegram endpoint: with the chat ID, never the bot token', async () => {
      const botToken = '123456789:AAHfakeTokenForTestsOnly_abcdefghij';
      telegram.respondWith({ status: 400, body: '{"ok":false}' });
      const chat = await createEndpoint({
        type: 'TELEGRAM',
        telegram: { botToken, chatId: '-1001234567890' },
        eventTypes: ['order.paid'],
      });
      await failuresSoFar(chat.id, 4);
      await listener();

      await send();
      await waitFor(async () => requestsTo('/alerts').length === 1);

      expect(sentTo('/alerts')[0].data).toMatchObject({
        endpointId: chat.id,
        destination: '-1001234567890',
      });
      expect(requestsTo('/alerts')[0].rawBody).not.toContain('AAHfake');
    });

    it('to a Telegram chat: in sentences', async () => {
      await orderEndpoint('/gone', { description: 'Warehouse' });
      await createEndpoint({
        type: 'TELEGRAM',
        telegram: {
          botToken: '123456789:AAHfakeTokenForTestsOnly_abcdefghij',
          chatId: '-1001234567890',
        },
        eventTypes: [ENDPOINT_DISABLED_EVENT_TYPE],
      });

      await send();
      await waitFor(async () => telegram.requests.length === 1);

      expect(
        (JSON.parse(telegram.requests[0].rawBody) as { text: string }).text,
      ).toContain(
        `disabled the endpoint “Warehouse” (${receiver.url}/gone).\nReason: ${GONE_REASON}.`,
      );
    });

    it('not to an endpoint subscribed to everything, to another type or of another application', async () => {
      await orderEndpoint('/gone');
      await createEndpoint({ url: `${receiver.url}/all` });
      await createEndpoint({
        url: `${receiver.url}/refunds`,
        eventTypes: ['order.refunded'],
      });
      const other = await createApplication(api, 'Somebody else');
      await listener('/theirs', appAuth(other.apiKey));
      const mine = await listener();

      await send();
      await waitFor(async () => requestsTo('/alerts').length === 1);
      await settled();

      const [message] = await messages();
      expect(message.deliveries.map((d) => d.endpointId)).toEqual([mine.id]);
      expect(sentTo('/all').map((body) => body.type)).toEqual(['order.paid']);
      expect(requestsTo('/refunds')).toEqual([]);
      expect(requestsTo('/theirs')).toEqual([]);
    });

    it('not when a person switched the endpoint off, even if a 410 arrives afterwards', async () => {
      const gone = await orderEndpoint('/gone');
      await listener();
      const release = holdAnswer();

      await send();
      await waitFor(async () => requestsTo('/gone').length === 1);
      await api
        .http()
        .patch(`/v1/endpoints/${gone.id}`)
        .set(auth)
        .send({ enabled: false })
        .expect(200);
      release();
      await settled();

      expect(await endpointRow(gone.id)).toMatchObject({
        enabled: false,
        disabledReason: 'Disabled manually',
      });
      expect(await messages()).toEqual([]);
    });

    it('once, when two dead letters arrive at the same time', async () => {
      const broken = await orderEndpoint('/broken');
      await failuresSoFar(broken.id, 4);
      await listener();
      // Holding the endpoint's row, both workers get as far as counting their
      // failure, and wait there.
      const hold = await holdTransaction(
        api.prisma,
        (tx) =>
          tx.$queryRaw`SELECT 1 FROM endpoints WHERE id = ${broken.id} FOR NO KEY UPDATE`,
      );
      try {
        await send();
        await send();
        await waitForBlockedQuery(api.prisma, 2);
      } finally {
        hold.commit();
      }
      await hold.done;
      await settled();

      expect(await endpointRow(broken.id)).toMatchObject({
        enabled: false,
        consecutiveFailures: 6,
      });
      expect(await messages()).toHaveLength(1);
      expect(requestsTo('/alerts')).toHaveLength(1);
    });

    it('once, when a 410 is also the fifth dead letter', async () => {
      const gone = await orderEndpoint('/gone');
      await failuresSoFar(gone.id, 4);
      await listener();

      await send();
      await waitFor(async () => requestsTo('/alerts').length === 1);
      await settled();

      expect(await messages()).toHaveLength(1);
      expect(sentTo('/alerts')[0].data.reason).toBe(GONE_REASON);
    });
  });

  /**
   * The request that led to the disabling is already out. If the transaction
   * that records it failed, it would be sent again. So nothing about the event
   * may make it fail, and nothing may deadlock with it. Each test holds a real
   * lock, to make the other thing happen exactly in the middle.
   */
  describe('the record of the attempt', () => {
    /** Creates a lock on the whole table, which only writers have to wait for. */
    const lockWritesTo = (table: string) =>
      holdTransaction(api.prisma, (tx) =>
        tx.$executeRawUnsafe(`LOCK TABLE ${table} IN SHARE MODE`),
      );

    /** Runs SQL that changes the schema, outside any transaction. */
    const sql = (statement: string) => api.prisma.$executeRawUnsafe(statement);

    /** A `/gone` endpoint whose answer is held back, one order sent to it. */
    const orderOnItsWay = async () => {
      const gone = await orderEndpoint('/gone');
      const release = holdAnswer();
      await send();
      await waitFor(async () => requestsTo('/gone').length === 1);
      const delivery = await api.prisma.delivery.findFirstOrThrow();
      return { gone, delivery, release };
    };

    it('is committed together with the event: no disabled endpoint without it', async () => {
      await listener();
      const { gone, release } = await orderOnItsWay();
      // From here nobody can write an event, so the worker gets stuck there.
      const lock = await lockWritesTo('events');
      try {
        release();
        await waitForBlockedQuery(api.prisma);
        // Nothing of it can be seen: all of it, or none of it.
        expect(await endpointRow(gone.id)).toMatchObject({ enabled: true });
        expect(await api.prisma.delivery.findFirstOrThrow()).toMatchObject({
          status: 'PENDING',
        });
      } finally {
        lock.commit();
      }
      await lock.done;
      await waitFor(async () => requestsTo('/alerts').length === 1);

      expect(await endpointRow(gone.id)).toMatchObject({ enabled: false });
      expect(requestsTo('/gone')).toHaveLength(1);
    });

    it("is kept when the event can't be stored, and the next dead letter switches the endpoint off", async () => {
      const gone = await orderEndpoint('/gone');
      await listener();
      // Stands for anything that could go wrong with storing the event.
      await sql(
        `ALTER TABLE events ADD CONSTRAINT refuse_it CHECK (event_type <> '${ENDPOINT_DISABLED_EVENT_TYPE}')`,
      );
      try {
        await send();
        await settled();
        expect(await api.prisma.delivery.findFirstOrThrow()).toMatchObject({
          status: 'FAILED',
          attemptCount: 1,
        });
        expect(await endpointRow(gone.id)).toMatchObject({
          enabled: true,
          consecutiveFailures: 1,
        });
        expect(requestsTo('/gone')).toHaveLength(1);
      } finally {
        await sql('ALTER TABLE events DROP CONSTRAINT refuse_it');
      }

      await send();
      await waitFor(async () => requestsTo('/alerts').length === 1);
      expect(await endpointRow(gone.id)).toMatchObject({ enabled: false });
      expect(await messages()).toHaveLength(1);
    });

    it('is kept when storing the event is slow, and the request is not sent again', async () => {
      const gone = await orderEndpoint('/gone');
      await listener();
      // The insert of the event takes longer than the transaction's 5 s.
      await sql(`CREATE OR REPLACE FUNCTION be_slow() RETURNS trigger
        LANGUAGE plpgsql AS
        $$ BEGIN PERFORM pg_sleep(6); RETURN NEW; END $$`);
      await sql(`CREATE TRIGGER be_slow BEFORE INSERT ON events FOR EACH ROW
        WHEN (NEW.event_type = '${ENDPOINT_DISABLED_EVENT_TYPE}')
        EXECUTE FUNCTION be_slow()`);
      try {
        await send();
        // Until the attempt is recorded, or the request goes out a second time.
        await waitFor(
          async () =>
            (await api.prisma.deliveryAttempt.count()) > 0 ||
            requestsTo('/gone').length > 1,
          { timeoutMs: 15_000 },
        );

        expect(requestsTo('/gone')).toHaveLength(1);
        expect(await api.prisma.delivery.findFirstOrThrow()).toMatchObject({
          status: 'FAILED',
          attemptCount: 1,
        });
        expect(await endpointRow(gone.id)).toMatchObject({ enabled: true });
        expect(await messages()).toEqual([]);
      } finally {
        await sql('DROP TRIGGER IF EXISTS be_slow ON events');
        await sql('DROP FUNCTION IF EXISTS be_slow');
      }
    });

    it('does not wait for a subscriber that is being deleted, which is left out', async () => {
      const gone = await orderEndpoint('/gone');
      const doomed = await listener('/doomed');
      await listener('/kept');
      const deletion = await holdTransaction(api.prisma, (tx) =>
        tx.endpoint.delete({ where: { id: doomed.id } }),
      );
      try {
        await send();
        // Recorded while the delete is still open.
        await waitFor(async () => {
          const delivery = await api.prisma.delivery.findFirst({
            where: { endpointId: gone.id, status: 'FAILED' },
          });
          return delivery ?? undefined;
        });
      } finally {
        deletion.commit();
      }
      await deletion.done;
      await settled();

      expect(requestsTo('/gone')).toHaveLength(1);
      expect(requestsTo('/kept')).toHaveLength(1);
      expect(requestsTo('/doomed')).toEqual([]);
    });

    it('makes a delete of a subscriber wait, which then takes the delivery with it', async () => {
      const doomed = await listener('/doomed');
      const kept = await listener('/kept');
      const { delivery, release } = await orderOnItsWay();
      // Stops the worker when it inserts the event's deliveries, which is after
      // it has locked the subscribers: a trigger that takes a lock held here.
      await sql(`CREATE OR REPLACE FUNCTION wait_for_the_test() RETURNS trigger
        LANGUAGE plpgsql AS
        $$ BEGIN PERFORM pg_advisory_xact_lock(158); RETURN NEW; END $$`);
      await sql(`CREATE TRIGGER wait_for_the_test BEFORE INSERT ON deliveries
        FOR EACH ROW EXECUTE FUNCTION wait_for_the_test()`);
      try {
        const lock = await holdTransaction(api.prisma, (tx) =>
          tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(158)'),
        );
        let deleting;
        try {
          release();
          await waitForBlockedQuery(api.prisma);
          // EndpointsService.remove; supertest sends it on `.then`.
          deleting = api
            .http()
            .delete(`/v1/endpoints/${doomed.id}`)
            .set(auth)
            .then((res) => res);
          await waitForBlockedQuery(api.prisma, 2); // for the worker's lock
        } finally {
          lock.commit();
        }
        await lock.done;

        expect((await deleting).status).toBe(204);
        expect(await resultOf(delivery.id)).toBe('failed'); // recorded
        const [message] = await messages();
        expect(message.deliveries.map((d) => d.endpointId)).toEqual([kept.id]);
      } finally {
        await sql('DROP TRIGGER IF EXISTS wait_for_the_test ON deliveries');
        await sql('DROP FUNCTION IF EXISTS wait_for_the_test');
      }
    });

    it.each([
      [
        'the whole application',
        () =>
          api.http().delete(`/v1/applications/${applicationId}`).set(adminAuth),
      ],
      [
        'the endpoint being disabled',
        (goneId: string) =>
          api.http().delete(`/v1/endpoints/${goneId}`).set(auth),
      ],
    ])(
      'does not deadlock with a delete of %s that arrives while it is written',
      async (_label, request) => {
        await listener();
        const { gone, delivery, release } = await orderOnItsWay();
        // The worker gets stuck halfway through, as it stores the event, with its
        // locks taken. (Holding the application's row would not do: a DELETE of
        // the application would then wait to replace the key, and meet the
        // worker only later, or not at all.)
        const lock = await lockWritesTo('events');
        let deleting;
        try {
          release();
          await waitForBlockedQuery(api.prisma);
          deleting = request(gone.id).then((res) => res);
          await waitForBlockedQuery(api.prisma, 2); // for the worker's delivery
        } finally {
          lock.commit();
        }
        await lock.done;

        expect((await deleting).status).toBe(204);
        // The worker was not the deadlock's victim either: it recorded.
        expect(await resultOf(delivery.id)).toBe('failed');
      },
    );

    it('finds nothing to record when the application is deleted first, and sends nothing again', async () => {
      await listener();
      const { delivery, release } = await orderOnItsWay();
      const deletion = await holdTransaction(api.prisma, (tx) =>
        tx.application.delete({ where: { id: applicationId } }),
      );
      try {
        release();
        await waitForBlockedQuery(api.prisma); // it records for a deleted row
      } finally {
        deletion.commit();
      }
      await deletion.done;

      expect(await resultOf(delivery.id)).toBe('not-found');
      expect(requestsTo('/gone')).toHaveLength(1);
      expect(await api.prisma.event.count()).toBe(0);
    });

    it('does not deadlock when two endpoints that get the event are disabled at once', async () => {
      // Each takes orders and asks to be told, so each event goes to the other.
      const both = ['order.paid', ENDPOINT_DISABLED_EVENT_TYPE];
      const one = await createEndpoint({
        url: `${receiver.url}/gone/one`,
        eventTypes: both,
      });
      const two = await createEndpoint({
        url: `${receiver.url}/gone/two`,
        eventTypes: both,
      });
      const alerts = await listener();
      const release = holdAnswer();
      await send();
      await waitFor(
        async () =>
          requestsTo('/gone/one').length === 1 &&
          requestsTo('/gone/two').length === 1,
      );
      // Both workers get as far as writing their event, each with its own
      // endpoint's row locked, and then want the other's.
      const lock = await lockWritesTo('events');
      try {
        release();
        await waitForBlockedQuery(api.prisma, 2);
      } finally {
        lock.commit();
      }
      await lock.done;
      await settled();

      const stored = await messages();
      const about = (event: (typeof stored)[number]) =>
        (event.payload as { endpointId: string }).endpointId;
      expect(stored.map(about).sort()).toEqual([one.id, two.id].sort());
      for (const event of stored) {
        const other = about(event) === one.id ? two.id : one.id;
        expect(event.deliveries.map((d) => d.endpointId).sort()).toEqual(
          [other, alerts.id].sort(),
        );
      }
    });
  });

  it('comes to an end when the endpoint that gets it is disabled too', async () => {
    const gone = await orderEndpoint('/gone');
    const deaf = await listener('/gone-listener');
    await listener();

    await send();
    await waitFor(async () => requestsTo('/alerts').length === 2);
    await settled();

    expect(await messages()).toHaveLength(2);
    expect(requestsTo('/gone-listener')).toHaveLength(1);
    expect(sentTo('/alerts').map((body) => body.data.endpointId)).toEqual(
      expect.arrayContaining([gone.id, deaf.id]),
    );
    expect(await endpointRow(deaf.id)).toMatchObject({ enabled: false });
  });

  describe('replaying what an endpoint missed', () => {
    it('leaves out the event about the endpoint itself, and no other', async () => {
      // Takes orders, and asks to be told about disabled endpoints.
      const mine = await createEndpoint({
        url: `${receiver.url}/gone/mine`,
        eventTypes: ['order.paid', ENDPOINT_DISABLED_EVENT_TYPE],
      });
      await createEndpoint({
        url: `${receiver.url}/gone/other`,
        eventTypes: ['order.refunded'],
      });
      // A 410 disables each, one after the other.
      const paid = await send();
      await settled();
      await send('order.refunded');
      await settled();
      const [aboutMine, aboutOther] = await messages();
      // A producer may send this type too: without an endpointId, or with ours.
      const withoutId = await send(ENDPOINT_DISABLED_EVENT_TYPE);
      await send(ENDPOINT_DISABLED_EVENT_TYPE, { endpointId: mine.id });
      // Repaired, and enabled again.
      receiver.reset();
      await api
        .http()
        .patch(`/v1/endpoints/${mine.id}`)
        .set(auth)
        .send({ enabled: true })
        .expect(200);

      const res = await replay(mine.id);
      await settled();

      expect(res.body).toEqual({ replayed: 3, nextCursor: null });
      const received = () =>
        requestsTo('/gone/mine')
          .map((r) => r.headers['webhook-id'])
          .sort();
      expect(received()).toEqual([paid.id, aboutOther.id, withoutId.id].sort());

      // Asked for by hand, it is sent all the same.
      await api
        .http()
        .post(`/v1/events/${aboutMine.id}/endpoints/${mine.id}/replay`)
        .set(auth)
        .expect(202);
      await waitFor(async () => received().includes(aboutMine.id));
    });
  });

  describe('the subscription rule', () => {
    it('is the same for "replay missed events"', async () => {
      await orderEndpoint('/gone');
      await send();
      await settled(); // the event is stored, and nobody asked for it
      expect(await messages()).toHaveLength(1);
      const everything = await createEndpoint({ url: `${receiver.url}/all` });
      const alerts = await listener();

      expect((await replay(everything.id)).body.replayed).toBe(1);
      expect((await replay(alerts.id)).body.replayed).toBe(1);
      await settled();

      expect(sentTo('/all').map((body) => body.type)).toEqual(['order.paid']);
      expect(sentTo('/alerts').map((body) => body.type)).toEqual([
        ENDPOINT_DISABLED_EVENT_TYPE,
      ]);
    });

    it('is the same for an event of that name from a producer', async () => {
      await createEndpoint({ url: `${receiver.url}/all` });
      await listener();

      await send(ENDPOINT_DISABLED_EVENT_TYPE);
      await settled();

      expect(requestsTo('/alerts')).toHaveLength(1);
      expect(requestsTo('/all')).toEqual([]);
    });
  });
});
