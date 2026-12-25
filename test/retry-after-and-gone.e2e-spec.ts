import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { DELIVERY_QUEUE, deliveryJobId } from '../src/queue/queue.constants.js';
import { configWith } from './helpers/config-override.js';
import { MockReceiver, MockResponse } from './helpers/mock-receiver.js';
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

const DAY_MS = 24 * 3_600_000;
const GONE_REASON =
  'Auto-disabled: the receiver answered 410 Gone (it no longer wants these webhooks)';

/**
 * What a receiver can ask of us: "not before then" (Retry-After) and "stop"
 * (410 Gone). The worker here has RETRY_SCHEDULE=50ms (2 attempts in total) and
 * DELIVERY_TIMEOUT_MS=5000, so that a test can hold a response back while it
 * does something else.
 */
describe('Retry-After and 410 Gone', () => {
  let api: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  let auth: { Authorization: string };

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    api = await createTestApp();
    worker = await createTestWorker((b) =>
      b
        .overrideProvider(ConfigService)
        .useValue(
          configWith({ RETRY_SCHEDULE: '50ms', DELIVERY_TIMEOUT_MS: '5000' }),
        ),
    );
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
    ).body as { id: string };

  const getEndpoint = async (id: string) =>
    (await api.http().get(`/v1/endpoints/${id}`).set(auth).expect(200))
      .body as Record<string, unknown>;

  const updateEndpoint = async (id: string, body: object) =>
    (
      await api
        .http()
        .patch(`/v1/endpoints/${id}`)
        .set(auth)
        .send(body)
        .expect(200)
    ).body as Record<string, unknown>;

  const sendEvent = async () =>
    (
      await api
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType: 'order.paid', payload: { n: 1 } })
        .expect(202)
    ).body as { id: string };

  /** Waits until the event's only delivery has made this many attempts. */
  const attempted = (eventId: string, attemptCount: number) =>
    waitFor(async () => {
      const delivery = await api.prisma.delivery.findFirst({
        where: { eventId, attemptCount },
      });
      return delivery ?? undefined;
    });

  /** Waits until the event's only delivery is finished. */
  const finished = (eventId: string) =>
    waitFor(async () => {
      const delivery = await api.prisma.delivery.findFirst({
        where: { eventId, status: { not: 'PENDING' } },
      });
      return delivery ?? undefined;
    });

  /** The job that will make the delivery's second attempt, if there is one. */
  const retryJob = (deliveryId: string) =>
    worker
      .get<Queue>(getQueueToken(DELIVERY_QUEUE))
      .getJob(deliveryJobId({ deliveryId, attemptNumber: 2 }));

  describe('Retry-After', () => {
    /** The first request gets `first()`, every later one a 200. */
    const failOnce = (first: () => MockResponse) => {
      let calls = 0;
      receiver.respondWith(() => (++calls === 1 ? first() : { status: 200 }));
    };

    /** Between the arrival of the first request and of the second. */
    const gapMs = () =>
      receiver.requests[1].receivedAt.getTime() -
      receiver.requests[0].receivedAt.getTime();

    it('a 503 that asks for 1 second is not retried before that', async () => {
      await createEndpoint();
      failOnce(() => ({ status: 503, headers: { 'retry-after': '1' } }));
      const delivery = await finished((await sendEvent()).id);

      expect(delivery).toMatchObject({ status: 'SUCCEEDED', attemptCount: 2 });
      expect(gapMs()).toBeGreaterThanOrEqual(1000);
    });

    it('a 429 that names a date is not retried before it', async () => {
      await createEndpoint();
      let date = '';
      failOnce(() => {
        // The format has whole seconds, so this is 1 to 2 seconds from now.
        date = new Date(Date.now() + 2000).toUTCString();
        return { status: 429, headers: { 'retry-after': date } };
      });
      const delivery = await finished((await sendEvent()).id);

      expect(delivery).toMatchObject({ status: 'SUCCEEDED', attemptCount: 2 });
      expect(receiver.requests[1].receivedAt.getTime()).toBeGreaterThanOrEqual(
        Date.parse(date),
      );
    });

    it('asked for a year, waits 24 hours: the row and the job alike', async () => {
      await createEndpoint();
      receiver.respondWith({
        status: 503,
        headers: { 'retry-after': String(365 * 86_400) },
      });
      const sentAt = Date.now();
      const delivery = await attempted((await sendEvent()).id, 1);

      expect(delivery.status).toBe('PENDING');
      const waitMs = delivery.nextAttemptAt!.getTime() - sentAt;
      expect(waitMs).toBeGreaterThanOrEqual(DAY_MS);
      expect(waitMs).toBeLessThan(DAY_MS + 5000);
      // Scheduled from the same number, so the reconciler won't wake it early.
      const job = await waitFor(() => retryJob(delivery.id));
      expect(job.delay).toBeGreaterThanOrEqual(DAY_MS);
      expect(job.delay).toBeLessThanOrEqual(DAY_MS + 50);
    });

    // The last one is a date to Date.parse: a looser reading would wait for it.
    it.each(['soon', '1.5', '2030-01-01'])(
      'ignores "%s": the schedule alone decides',
      async (value) => {
        await createEndpoint();
        failOnce(() => ({ status: 503, headers: { 'retry-after': value } }));
        const delivery = await finished((await sendEvent()).id);

        expect(delivery.status).toBe('SUCCEEDED');
        expect(gapMs()).toBeLessThan(1000);
      },
    );

    it('a 404 stays a permanent failure', async () => {
      await createEndpoint();
      receiver.respondWith({ status: 404, headers: { 'retry-after': '1' } });
      const delivery = await finished((await sendEvent()).id);

      expect(delivery).toMatchObject({
        status: 'FAILED',
        attemptCount: 1,
        nextAttemptAt: null,
      });
      expect(await retryJob(delivery.id)).toBeUndefined();
    });

    it('the last attempt is still a dead letter', async () => {
      await createEndpoint();
      receiver.respondWith({ status: 503, headers: { 'retry-after': '1' } });
      const delivery = await finished((await sendEvent()).id);

      expect(delivery).toMatchObject({
        status: 'FAILED',
        attemptCount: 2,
        nextAttemptAt: null,
      });
      expect(receiver.requests).toHaveLength(2);
    });
  });

  describe('410 Gone', () => {
    it('disables the endpoint and says why; what was waiting is not sent; it can be enabled again', async () => {
      const endpoint = await createEndpoint();
      // One delivery is told to come back in a second, and is still waiting
      // when another one is told that we are not wanted any more.
      receiver.respondWith({ status: 503, headers: { 'retry-after': '1' } });
      const waiting = await sendEvent();
      await attempted(waiting.id, 1);
      receiver.respondWith({ status: 410 });
      const gone = await sendEvent();

      expect(await finished(gone.id)).toMatchObject({
        status: 'FAILED',
        attemptCount: 1,
        lastError: 'HTTP 410',
      });
      expect(await getEndpoint(endpoint.id)).toMatchObject({
        enabled: false,
        disabledAt: expect.any(String),
        disabledReason: GONE_REASON,
        consecutiveFailures: 1,
      });
      // New events are not queued for it, and the waiting delivery is
      // dead-lettered without a request.
      const later = await sendEvent();
      expect(
        await api.prisma.delivery.count({ where: { eventId: later.id } }),
      ).toBe(0);
      expect(await finished(waiting.id)).toMatchObject({
        status: 'FAILED',
        attemptCount: 1,
        lastError: 'Endpoint disabled',
      });
      expect(receiver.requests).toHaveLength(2);

      receiver.respondWith({ status: 200 });
      expect(
        await updateEndpoint(endpoint.id, { enabled: true }),
      ).toMatchObject({ enabled: true, disabledReason: null });
      expect((await finished((await sendEvent()).id)).status).toBe('SUCCEEDED');
    });

    it('a late 410 from the old URL does not disable the repaired endpoint', async () => {
      const endpoint = await createEndpoint({ url: `${receiver.url}/old` });
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let calls = 0;
      // The first request to the old URL is slow, the second answers at once.
      receiver.respondWith(() => ({
        status: 410,
        after: ++calls === 1 ? held : undefined,
      }));
      try {
        const slow = await sendEvent();
        await waitFor(async () => receiver.requests.length === 1);
        await finished((await sendEvent()).id);
        expect(await getEndpoint(endpoint.id)).toMatchObject({
          enabled: false,
        });

        // The owner sees the 410, fixes the URL and enables the endpoint again,
        await updateEndpoint(endpoint.id, {
          url: `${receiver.url}/new`,
          enabled: true,
        });
        // and only then does the old URL answer the first request.
        release();
        expect(await finished(slow.id)).toMatchObject({
          status: 'FAILED',
          lastError: 'HTTP 410',
        });
        expect(await getEndpoint(endpoint.id)).toMatchObject({
          enabled: true,
          disabledReason: null,
        });
      } finally {
        release();
      }
    });
  });
});
