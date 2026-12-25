import { ConfigService } from '@nestjs/config';
import { TestingModule } from '@nestjs/testing';
import {
  STATS_STATEMENT_TIMEOUT_MS,
  StatsService,
} from '../src/stats/stats.service.js';
import { configWith } from './helpers/config-override.js';
import { MockReceiver } from './helpers/mock-receiver.js';
import { holdTransaction } from './helpers/pg-locks.js';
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
import { TEST_ENV } from './test-env.js';

const HOUR = 3_600_000;
/** A fixed "now" for the tests that care where the borders are. */
const NOW = new Date('2026-03-10T12:34:56.789Z');
/** 24 hours before NOW, rounded down to the hour: where its window starts. */
const FROM = new Date('2026-03-09T12:00:00.000Z');

const plus = (date: Date, ms: number) => new Date(date.getTime() + ms);
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const none = { succeeded: 0, failed: 0, pending: 0 };

// A 400 is the "failed for good" used here: a 410 would disable the endpoint too.
describe('Statistics: GET /v1/stats', () => {
  let ctx: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  let applicationId: string;
  let auth: { Authorization: string };

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    ctx = await createTestApp();
    worker = await createTestWorker();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma, worker);
    receiver.reset();
    const app = await createApplication(ctx);
    applicationId = app.id;
    auth = appAuth(app.apiKey);
  });
  afterAll(async () => {
    await worker.close();
    await ctx.app.close();
    await receiver.close();
    await flushTestRedis();
  });

  const getStats = async (query = {}, who = auth) =>
    (await ctx.http().get('/v1/stats').query(query).set(who).expect(200)).body;

  /** The service, so a test can say what time it is. */
  const statsAt = (now: Date, hours = 24) =>
    ctx.app.get(StatsService).overview(applicationId, hours, now);

  const createEndpoint = async (
    data: Record<string, unknown> = {},
    owner = applicationId,
  ): Promise<string> =>
    (
      await ctx.prisma.endpoint.create({
        data: {
          applicationId: owner,
          url: 'https://example.com/hook',
          secret: 'whsec_test',
          ...data,
        },
      })
    ).id;

  /** One delivery, written straight into the database with an event of its own. */
  const insertDelivery = async (
    endpointId: string,
    {
      status = 'SUCCEEDED',
      createdAt = new Date(),
      tookMs = 0,
      lastError,
      eventId,
      owner = applicationId,
    }: {
      status?: 'SUCCEEDED' | 'FAILED' | 'PENDING';
      createdAt?: Date;
      tookMs?: number;
      lastError?: string;
      eventId?: string;
      owner?: string;
    } = {},
  ) => {
    const event =
      eventId ??
      (
        await ctx.prisma.event.create({
          data: {
            applicationId: owner,
            eventType: 'order.paid',
            payload: {},
            createdAt,
          },
        })
      ).id;
    return ctx.prisma.delivery.create({
      data: {
        eventId: event,
        endpointId,
        status,
        createdAt,
        completedAt: status === 'PENDING' ? null : plus(createdAt, tookMs),
        lastError,
      },
    });
  };

  const endpointViaApi = async (path = '/hook'): Promise<string> =>
    (
      await ctx
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: `${receiver.url}${path}` })
        .expect(201)
    ).body.id;

  const sendEvent = async (eventType = 'order.paid'): Promise<string> =>
    (
      await ctx
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType, payload: {} })
        .expect(202)
    ).body.id;

  /** Waits until no delivery of the event is PENDING. */
  const settled = (eventId: string) =>
    waitFor(
      async () =>
        (await ctx.prisma.delivery.count({
          where: { eventId, status: 'PENDING' },
        })) === 0,
    );

  describe('the numbers', () => {
    it('counts what was delivered and what failed, in total and in the buckets', async () => {
      await endpointViaApi();
      receiver.respondWith((request) => ({
        status: request.rawBody.includes('order.refused') ? 400 : 200,
      }));
      for (const type of ['order.paid', 'order.paid', 'order.refused']) {
        await settled(await sendEvent(type));
      }

      const stats = await getStats();

      expect(stats.totals).toEqual({ succeeded: 2, failed: 1, pending: 0 });
      expect(stats.latencyMs.p50).toBeGreaterThanOrEqual(0);
      expect(stats.latencyMs.p95).toBeGreaterThanOrEqual(stats.latencyMs.p50);
      expect(stats.bucketMinutes).toBe(60);
      expect(stats.buckets).toHaveLength(25);
      // Everything was just created, so it is all in the last bucket.
      expect(stats.buckets[24]).toMatchObject(stats.totals);
      expect(stats.buckets[0]).toMatchObject(none);
      expect(new Date(stats.from).toISOString()).toBe(stats.buckets[0].start);
      expect(stats.to > stats.buckets[24].start).toBe(true);
    });

    it('counts a delivery in the bucket of the time it was created, borders included', async () => {
      const endpoint = await createEndpoint();
      const rows = [
        { createdAt: plus(FROM, -1), status: 'SUCCEEDED' as const }, // too old
        { createdAt: FROM, status: 'SUCCEEDED' as const },
        { createdAt: plus(FROM, HOUR - 1), status: 'FAILED' as const },
        { createdAt: plus(FROM, HOUR), status: 'PENDING' as const },
        { createdAt: NOW, status: 'PENDING' as const },
        { createdAt: plus(NOW, 1), status: 'SUCCEEDED' as const }, // after `to`
      ];
      for (const row of rows) await insertDelivery(endpoint, row);

      const stats = await statsAt(NOW);

      expect(stats.from).toEqual(FROM);
      expect(stats.to).toEqual(NOW);
      expect(stats.buckets).toHaveLength(25);
      expect(stats.buckets[0]).toEqual({
        start: FROM,
        succeeded: 1,
        failed: 1,
        pending: 0,
      });
      expect(stats.buckets[1]).toEqual({
        start: plus(FROM, HOUR),
        succeeded: 0,
        failed: 0,
        pending: 1,
      });
      expect(stats.buckets[24]).toEqual({
        start: plus(FROM, 24 * HOUR),
        succeeded: 0,
        failed: 0,
        pending: 1,
      });
      // The hours in between have nothing, and are listed all the same.
      expect(stats.buckets.slice(2, 24)).toEqual(
        Array.from({ length: 22 }, (_, i) => ({
          start: plus(FROM, (i + 2) * HOUR),
          ...none,
        })),
      );
      expect(stats.totals).toEqual({ succeeded: 1, failed: 1, pending: 2 });
    });

    it('looks further back when asked for more hours', async () => {
      const endpoint = await createEndpoint();
      await insertDelivery(endpoint, { createdAt: plus(NOW, -30 * HOUR) });

      expect((await statsAt(NOW, 24)).totals.succeeded).toBe(0);
      expect((await statsAt(NOW, 48)).totals.succeeded).toBe(1);
    });

    it('gives the p50 and p95 of the time from creation to completion of what succeeded', async () => {
      const endpoint = await createEndpoint();
      // 10, 20, ... 200 ms: the 10th of 20 values is the p50, the 19th the p95.
      for (let i = 1; i <= 20; i++) {
        await insertDelivery(endpoint, { createdAt: NOW, tookMs: i * 10 });
      }
      // Neither a failed delivery nor a pending one has a delivery time.
      await insertDelivery(endpoint, {
        status: 'FAILED',
        createdAt: NOW,
        tookMs: 60_000,
      });
      await insertDelivery(endpoint, { status: 'PENDING', createdAt: NOW });

      expect((await statsAt(NOW)).latencyMs).toEqual({ p50: 100, p95: 190 });
    });

    it('has no latency when nothing succeeded', async () => {
      const endpoint = await createEndpoint();
      await insertDelivery(endpoint, { status: 'FAILED' });

      const stats = await getStats();

      expect(stats.latencyMs).toBeNull();
      expect(stats.totals.failed).toBe(1);
    });

    it.each([
      ['without endpoints', false],
      ['with endpoints and no deliveries', true],
    ])('answers zeros for an application %s', async (_name, withEndpoint) => {
      if (withEndpoint) await createEndpoint();

      const stats = await getStats();

      expect(stats).toMatchObject({
        totals: none,
        latencyMs: null,
        failingEndpoints: [],
        failingEndpointCount: 0,
        disabledEndpoints: [],
        disabledEndpointCount: 0,
      });
      expect(stats.buckets).toHaveLength(25);
      for (const bucket of stats.buckets) expect(bucket).toMatchObject(none);
    });
  });

  describe('failing endpoints', () => {
    it('lists the endpoints with dead letters, worst first, with the latest error', async () => {
      const twoFailures = await createEndpoint({ description: 'Billing' });
      const threeFailures = await createEndpoint();
      const healthy = await createEndpoint();
      const at = (minutesAgo: number) => plus(NOW, -minutesAgo * 60_000);
      await insertDelivery(twoFailures, {
        status: 'FAILED',
        createdAt: at(30),
        lastError: 'HTTP 500',
      });
      await insertDelivery(twoFailures, {
        status: 'FAILED',
        createdAt: at(20),
        tookMs: 1000,
        lastError: 'HTTP 400',
      });
      for (const minutesAgo of [50, 40, 10]) {
        await insertDelivery(threeFailures, {
          status: 'FAILED',
          createdAt: at(minutesAgo),
          lastError: `timeout ${minutesAgo}`,
        });
      }
      await insertDelivery(healthy, { createdAt: at(5) });

      const stats = await statsAt(NOW);

      expect(stats.failingEndpoints).toEqual([
        {
          id: threeFailures,
          type: 'HTTP',
          url: 'https://example.com/hook',
          description: null,
          enabled: true,
          deadLetters: 3,
          lastFailedAt: at(10),
          lastError: 'timeout 10',
        },
        {
          id: twoFailures,
          type: 'HTTP',
          url: 'https://example.com/hook',
          description: 'Billing',
          enabled: true,
          deadLetters: 2,
          // When it failed, not when it was created.
          lastFailedAt: plus(at(20), 1000),
          lastError: 'HTTP 400',
        },
      ]);
      expect(stats.failingEndpointCount).toBe(2);
    });

    it('lists at most 10 and says how many there are', async () => {
      // 12 endpoints with 1 to 12 dead letters each.
      const endpoints: string[] = [];
      for (let failures = 1; failures <= 12; failures++) {
        const id = await createEndpoint();
        endpoints.push(id);
        for (let i = 0; i < failures; i++) {
          await insertDelivery(id, { status: 'FAILED' });
        }
      }

      const stats = await getStats();

      expect(stats.failingEndpoints.map((e: { id: string }) => e.id)).toEqual(
        endpoints.toReversed().slice(0, 10),
      );
      expect(stats.failingEndpointCount).toBe(12);
    });

    it('drops a dead letter that was replayed successfully, but still counts it as failed', async () => {
      const endpointId = await endpointViaApi();
      receiver.respondWith({ status: 400 });
      const eventId = await sendEvent();
      await settled(eventId);
      expect((await getStats()).failingEndpoints).toEqual([
        expect.objectContaining({
          id: endpointId,
          deadLetters: 1,
          lastError: 'HTTP 400',
        }),
      ]);

      // The replay fails too: still one thing to do, but two failed deliveries.
      await ctx
        .http()
        .post(`/v1/events/${eventId}/replay`)
        .set(auth)
        .expect(202);
      await settled(eventId);
      let stats = await getStats();
      expect(stats.totals).toEqual({ succeeded: 0, failed: 2, pending: 0 });
      expect(stats.failingEndpoints).toEqual([
        expect.objectContaining({ id: endpointId, deadLetters: 1 }),
      ]);

      // This replay gets through: nothing left to do, and history says 2 failed.
      receiver.respondWith({ status: 200 });
      await ctx
        .http()
        .post(`/v1/events/${eventId}/replay`)
        .set(auth)
        .expect(202);
      await settled(eventId);
      stats = await getStats();
      expect(stats.totals).toEqual({ succeeded: 1, failed: 2, pending: 0 });
      expect(stats.failingEndpoints).toEqual([]);
      expect(stats.failingEndpointCount).toBe(0);
    });

    it('does not ask for attention while a replay is on its way', async () => {
      const endpoint = await createEndpoint();
      const failed = await insertDelivery(endpoint, {
        status: 'FAILED',
        createdAt: minutesAgo(2),
      });
      await insertDelivery(endpoint, {
        status: 'PENDING',
        eventId: failed.eventId,
        createdAt: minutesAgo(1),
      });

      const stats = await getStats();

      expect(stats.totals).toEqual({ succeeded: 0, failed: 1, pending: 1 });
      expect(stats.failingEndpoints).toEqual([]);
    });

    it('judges each endpoint on its own', async () => {
      const [replayed, leftAlone] = [
        await createEndpoint(),
        await createEndpoint(),
      ];
      const { eventId } = await insertDelivery(replayed, {
        status: 'FAILED',
        createdAt: minutesAgo(2),
      });
      await insertDelivery(leftAlone, {
        status: 'FAILED',
        eventId,
        createdAt: minutesAgo(2),
      });
      await insertDelivery(replayed, { eventId, createdAt: minutesAgo(1) });

      expect((await getStats()).failingEndpoints).toEqual([
        expect.objectContaining({ id: leftAlone, deadLetters: 1 }),
      ]);
    });
  });

  describe('disabled endpoints', () => {
    it('lists them with the reason, most recently disabled first, at most 10', async () => {
      const disabled: string[] = [];
      for (let i = 0; i < 11; i++) {
        disabled.push(
          await createEndpoint({
            enabled: false,
            disabledAt: plus(FROM, i * HOUR),
            disabledReason: `Auto-disabled ${i}`,
          }),
        );
      }
      await createEndpoint(); // enabled: not listed
      // One that a person switches off now, the most recent of all.
      const byHand = await endpointViaApi();
      await ctx
        .http()
        .patch(`/v1/endpoints/${byHand}`)
        .set(auth)
        .send({ enabled: false })
        .expect(200);

      const stats = await getStats();

      expect(stats.disabledEndpoints.map((e: { id: string }) => e.id)).toEqual(
        [byHand, ...disabled.toReversed()].slice(0, 10),
      );
      expect(stats.disabledEndpointCount).toBe(12);
      expect(stats.disabledEndpoints[0]).toEqual({
        id: byHand,
        type: 'HTTP',
        url: `${receiver.url}/hook`,
        description: null,
        disabledReason: 'Disabled manually',
        disabledAt: expect.any(String),
      });
      expect(stats.disabledEndpoints[1].disabledReason).toBe(
        'Auto-disabled 10',
      );
    });

    it('never returns a bot token, a chat ID or a signing secret', async () => {
      const telegram = await createEndpoint({
        type: 'TELEGRAM',
        url: null,
        telegramBotToken: '123456:do-not-leak-this-token',
        telegramChatId: '-100987654321',
        secret: 'whsec_do-not-leak-this-secret',
        enabled: false,
        disabledAt: new Date(),
      });
      await insertDelivery(telegram, { status: 'FAILED' });

      const res = await ctx.http().get('/v1/stats').set(auth).expect(200);

      expect(res.body.failingEndpoints).toHaveLength(1);
      expect(res.body.failingEndpoints[0].url).toBeNull();
      expect(res.body.disabledEndpoints).toHaveLength(1);
      expect(res.text).not.toMatch(/do-not-leak|100987654321|whsec_/);
    });
  });

  describe('test sends', () => {
    /** `POST /v1/endpoints/:id/test`, and waits for it to be delivered. */
    const sendTest = async (endpointId: string) => {
      const res = await ctx
        .http()
        .post(`/v1/endpoints/${endpointId}/test`)
        .set(auth)
        .expect(202);
      await settled(res.body.id);
    };

    it('are left out of the numbers and of what needs attention', async () => {
      const endpoint = await endpointViaApi();
      receiver.respondWith({ status: 400 });
      await sendTest(endpoint);
      receiver.respondWith({ status: 200 });
      await sendTest(endpoint);

      const stats = await getStats();

      expect(stats).toMatchObject({
        totals: none,
        latencyMs: null,
        failingEndpoints: [],
        failingEndpointCount: 0,
      });
    });

    it('are told apart by their mark, not by the event type name', async () => {
      await endpointViaApi();
      await settled(await sendEvent('hookrelay.test'));

      expect((await getStats()).totals).toEqual({ ...none, succeeded: 1 });
    });
  });

  describe('tenant isolation', () => {
    it("shows nothing of another application's deliveries or endpoints", async () => {
      const endpoint = await createEndpoint();
      await insertDelivery(endpoint, { status: 'FAILED' });
      await insertDelivery(endpoint, { tookMs: 50 });
      await createEndpoint({ enabled: false, disabledAt: new Date() });
      const stranger = await createApplication(ctx, 'Other');
      const theirs = await createEndpoint({}, stranger.id);
      await insertDelivery(theirs, { owner: stranger.id, tookMs: 7 });

      const mine = await getStats();
      const other = await getStats({}, appAuth(stranger.apiKey));

      expect(mine.totals).toEqual({ succeeded: 1, failed: 1, pending: 0 });
      expect(mine.latencyMs).toEqual({ p50: 50, p95: 50 });
      expect(other.totals).toEqual({ succeeded: 1, failed: 0, pending: 0 });
      expect(other.latencyMs).toEqual({ p50: 7, p95: 7 });
      expect(other.failingEndpoints).toEqual([]);
      expect(other.disabledEndpoints).toEqual([]);
      expect(other.disabledEndpointCount).toBe(0);
    });
  });

  describe('the request', () => {
    it.each(['0', '169', '1.5', 'abc', ''])(
      'refuses hours=%p with a 400',
      async (hours) => {
        await ctx
          .http()
          .get('/v1/stats')
          .query({ hours })
          .set(auth)
          .expect(400);
      },
    );

    it.each([
      [1, 5],
      [168, 360],
    ])('accepts hours=%i', async (hours, bucketMinutes) => {
      expect((await getStats({ hours })).bucketMinutes).toBe(bucketMinutes);
    });

    it('looks at 24 hours by default', async () => {
      const stats = await getStats();

      expect(stats.bucketMinutes).toBe(60);
      expect(stats.buckets).toHaveLength(25);
    });

    it('needs an application key', async () => {
      await ctx.http().get('/v1/stats').expect(401);
    });
  });

  describe('the time limit', () => {
    it('answers 503 when a query takes too long, and Postgres cancels it', async () => {
      const limited = await createTestApp((builder) =>
        builder.overrideProvider(STATS_STATEMENT_TIMEOUT_MS).useValue(200),
      );
      // A lock that makes every read of deliveries wait for as long as it is held.
      const lock = await holdTransaction(ctx.prisma, (tx) =>
        tx.$executeRawUnsafe('LOCK TABLE deliveries IN ACCESS EXCLUSIVE MODE'),
      );
      try {
        const res = await limited.http().get('/v1/stats').set(auth).expect(503);
        expect(res.body.message).toContain('ask for fewer hours');

        // Not just abandoned by the API: none of its statements is left waiting
        // in the database. (Prisma's own queries write "public"."deliveries".)
        const [{ waiting }] = await ctx.prisma.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FROM deliveries d%'`;
        expect(waiting).toBe(0);
        lock.commit();
        await lock.done;

        // The connection is fine, and the next request is not cut short.
        await limited.http().get('/v1/stats').set(auth).expect(200);
      } finally {
        // Closed first: if the test failed, the lock may be gone already and
        // `done` rejects, which would leave the second app open for ever.
        lock.commit();
        await limited.app.close();
        await lock.done;
      }
    });
  });

  describe('time zones', () => {
    it('gives the same answer when the database session runs in another one', async () => {
      const url = new URL(TEST_ENV.DATABASE_URL);
      // +05:45, not a whole hour: a local-time mistake would move the borders.
      url.searchParams.set('options', '-c TimeZone=Asia/Kathmandu');
      const elsewhere = await createTestApp((builder) =>
        builder
          .overrideProvider(ConfigService)
          .useValue(configWith({ DATABASE_URL: url.toString() })),
      );
      const [zone] = await elsewhere.prisma.$queryRaw<{ TimeZone: string }[]>`
        SHOW TimeZone`;
      expect(zone.TimeZone).toBe('Asia/Kathmandu');
      try {
        const endpoint = await createEndpoint();
        await insertDelivery(endpoint, { createdAt: FROM, tookMs: 20 });
        await insertDelivery(endpoint, {
          status: 'FAILED',
          createdAt: plus(NOW, -HOUR),
          lastError: 'HTTP 500',
        });

        const stats = await elsewhere.app
          .get(StatsService)
          .overview(applicationId, 24, NOW);

        expect(stats.buckets[0]).toMatchObject({ start: FROM, succeeded: 1 });
        expect(stats.buckets[23]).toMatchObject({ failed: 1 });
        expect(stats.failingEndpoints[0].lastFailedAt).toEqual(
          plus(NOW, -HOUR),
        );
        expect(stats).toEqual(await statsAt(NOW));
      } finally {
        await elsewhere.app.close();
      }
    });
  });
});
