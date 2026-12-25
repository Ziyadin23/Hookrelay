import { TestingModule } from '@nestjs/testing';
import { Webhook } from 'standardwebhooks';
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
import { FAKE_TELEGRAM_PORT } from './test-env.js';

const BOT_TOKEN = '123456789:AAHfakeTokenForTestsOnly_abcdefghij';
const CHAT_ID = '-1001234567890';
const PAYLOAD = { message: 'This is a test event from Hookrelay.' };

/** POST /v1/endpoints/:id/test, delivered by the real worker. */
describe('Sending a test event to one endpoint', () => {
  let api: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  let telegram: MockReceiver; // plays api.telegram.org
  let auth: { Authorization: string };

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    telegram = await MockReceiver.start(FAKE_TELEGRAM_PORT);
    api = await createTestApp();
    worker = await createTestWorker();
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    receiver.reset();
    telegram.reset();
    telegram.respondWith({
      status: 200,
      body: '{"ok":true,"result":{"message_id":1}}',
    });
    auth = appAuth((await createApplication(api)).apiKey);
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await receiver.close();
    await telegram.close();
    await flushTestRedis();
  });

  const createEndpoint = async (
    body: Record<string, unknown>,
    headers = auth,
  ) =>
    (await api.http().post('/v1/endpoints').set(headers).send(body).expect(201))
      .body as { id: string; secret: string };

  const httpEndpoint = (path: string, eventTypes: string[] = []) =>
    createEndpoint({ url: `${receiver.url}${path}`, eventTypes });

  const sendTest = (endpointId: string) =>
    api.http().post(`/v1/endpoints/${endpointId}/test`).set(auth);

  const getEvent = async (path: string) =>
    (await api.http().get(`/v1/events/${path}`).set(auth).expect(200)).body;

  /** The event's delivery once the worker is done with it, with its attempts. */
  const settled = (eventId: string) =>
    waitFor(async () => {
      const delivery = await api.prisma.delivery.findFirst({
        where: { eventId, status: { not: 'PENDING' } },
        include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
      });
      return delivery ?? undefined;
    });

  it('answers 202 with the event and its one delivery, as GET /v1/events/:id shows them', async () => {
    const endpoint = await httpEndpoint('/orders', ['order.paid']);

    const { body } = await sendTest(endpoint.id).expect(202);

    expect(body).toEqual({
      id: expect.any(String),
      eventType: 'hookrelay.test',
      payload: PAYLOAD,
      isTest: true,
      createdAt: expect.any(String),
      deliveries: [
        {
          id: expect.any(String),
          endpointId: endpoint.id,
          status: 'PENDING',
          attemptCount: 0,
          nextAttemptAt: body.createdAt,
          lastError: null,
          isReplay: false,
          completedAt: null,
          createdAt: expect.any(String),
        },
      ],
    });
    await settled(body.id);
    expect(await getEvent(body.id)).toEqual({
      ...body,
      deliveries: [
        {
          ...body.deliveries[0],
          status: 'SUCCEEDED',
          attemptCount: 1,
          nextAttemptAt: null,
          completedAt: expect.any(String),
        },
      ],
    });
  });

  it('delivers it, signed, to that endpoint and to no other, whatever they subscribe to', async () => {
    const target = await httpEndpoint('/target', ['order.paid']); // not to this type
    await httpEndpoint('/everything'); // to every type
    await httpEndpoint('/tests', ['hookrelay.test']); // to exactly this type

    const event = (await sendTest(target.id).expect(202)).body;
    const delivery = await settled(event.id);

    expect(delivery.status).toBe('SUCCEEDED');
    // One delivery in total: nothing can ever be sent to the other two.
    expect(await api.prisma.delivery.count()).toBe(1);
    expect(receiver.requests.map((r) => r.path)).toEqual(['/target']);

    const { headers, rawBody } = receiver.requests[0];
    expect(headers['webhook-id']).toBe(event.id);
    expect(verifyWebhook(target.secret, headers, rawBody)).toEqual({
      id: event.id,
      type: 'hookrelay.test',
      timestamp: event.createdAt,
      data: PAYLOAD,
    });
    // The official Standard Webhooks library agrees.
    new Webhook(target.secret).verify(
      rawBody,
      headers as Record<string, string>,
    );
    expect((await getEvent(`${event.id}/attempts`)).data).toMatchObject([
      {
        endpointId: target.id,
        attemptNumber: 1,
        outcome: 'SUCCESS',
        statusCode: 200,
      },
    ]);
  });

  it('is retried like any delivery, with every attempt in the log', async () => {
    const endpoint = await httpEndpoint('/flaky');
    let calls = 0;
    receiver.respondWith(() => ({ status: ++calls === 1 ? 500 : 200 }));

    const event = (await sendTest(endpoint.id).expect(202)).body;
    const delivery = await settled(event.id);

    expect(delivery.status).toBe('SUCCEEDED');
    expect(delivery.attempts.map((a) => a.outcome)).toEqual([
      'RETRYABLE_FAILURE',
      'SUCCESS',
    ]);
  });

  it('reaches a Telegram endpoint too', async () => {
    const endpoint = await createEndpoint({
      type: 'TELEGRAM',
      telegram: { botToken: BOT_TOKEN, chatId: CHAT_ID },
    });

    const event = (await sendTest(endpoint.id).expect(202)).body;
    const delivery = await settled(event.id);

    expect(delivery.status).toBe('SUCCEEDED');
    expect(telegram.requests).toHaveLength(1);
    expect(telegram.requests[0].path).toBe(`/bot${BOT_TOKEN}/sendMessage`);
    expect(JSON.parse(telegram.requests[0].rawBody)).toMatchObject({
      chat_id: CHAT_ID,
      text: expect.stringContaining('hookrelay.test'),
    });
  });

  it('is the only kind of event marked isTest, wherever an event is returned', async () => {
    // The type name says nothing: anyone may send an event with it.
    const real = await api
      .http()
      .post('/v1/events')
      .set(auth)
      .send({ eventType: 'hookrelay.test', payload: {} })
      .expect(202);
    expect(real.body.isTest).toBe(false);
    const endpoint = await httpEndpoint('/orders');

    const test = await sendTest(endpoint.id).expect(202);

    const list = await api.http().get('/v1/events').set(auth).expect(200);
    expect(
      list.body.data.map((e: { id: string; isTest: boolean }) => [
        e.id,
        e.isTest,
      ]),
    ).toEqual([
      [test.body.id, true],
      [real.body.id, false],
    ]);
    expect((await getEvent(real.body.id)).isTest).toBe(false);
  });

  it("answers 404 for an endpoint that isn't this application's, and stores nothing", async () => {
    const other = appAuth((await createApplication(api, 'Other')).apiKey);
    const theirs = await createEndpoint(
      { url: `${receiver.url}/theirs` },
      other,
    );

    for (const id of [theirs.id, 'no-such-endpoint']) {
      const res = await sendTest(id).expect(404);
      expect(res.body.message).toBe('Endpoint not found');
    }
    expect(await api.prisma.event.count()).toBe(0);
    expect(await api.prisma.delivery.count()).toBe(0);
  });

  it('answers 409 for a disabled endpoint, and stores nothing', async () => {
    const endpoint = await httpEndpoint('/orders');
    await api
      .http()
      .patch(`/v1/endpoints/${endpoint.id}`)
      .set(auth)
      .send({ enabled: false })
      .expect(200);

    const res = await sendTest(endpoint.id).expect(409);

    expect(res.body.message).toBe('Endpoint is disabled; re-enable it first');
    expect(await api.prisma.event.count()).toBe(0);
    expect(await api.prisma.delivery.count()).toBe(0);
  });

  it('lists its answers in the OpenAPI document', async () => {
    const { body } = await api.http().get('/docs-json').expect(200);

    const { responses } = body.paths['/v1/endpoints/{id}/test'].post;
    expect(Object.keys(responses).sort()).toEqual([
      '202',
      '401',
      '404',
      '409',
      '429',
    ]);
    expect(responses['429'].headers['Retry-After'].schema.type).toBe('integer');
  });
});
