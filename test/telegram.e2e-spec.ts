import { TestingModule } from '@nestjs/testing';
import { formatTelegramMessage } from '../src/delivery/telegram.js';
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
const telegramOk = {
  status: 200,
  body: '{"ok":true,"result":{"message_id":1}}',
};

describe('Telegram destination', () => {
  let api: TestContext;
  let worker: TestingModule;
  let telegram: MockReceiver; // plays api.telegram.org
  let auth: { Authorization: string };

  beforeAll(async () => {
    await flushTestRedis();
    telegram = await MockReceiver.start(FAKE_TELEGRAM_PORT);
    api = await createTestApp();
    worker = await createTestWorker();
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    telegram.reset();
    telegram.respondWith(telegramOk);
    auth = appAuth((await createApplication(api)).apiKey);
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await telegram.close();
    await flushTestRedis();
  });

  const createTelegramEndpoint = (extra: Record<string, unknown> = {}) =>
    api
      .http()
      .post('/v1/endpoints')
      .set(auth)
      .send({
        type: 'TELEGRAM',
        telegram: { botToken: BOT_TOKEN, chatId: CHAT_ID },
        ...extra,
      });

  const sendEvent = async (payload: object = { orderId: 1001 }) =>
    (
      await api
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType: 'order.paid', payload })
        .expect(202)
    ).body as { id: string; createdAt: string };

  const settled = (eventId: string) =>
    waitFor(async () => {
      const d = await api.prisma.delivery.findFirst({
        where: { eventId, status: { not: 'PENDING' } },
        include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
      });
      return d ?? undefined;
    });

  describe('creating', () => {
    it('stores the chat; never returns the bot token; defaults to 1 message/s', async () => {
      const res = await createTelegramEndpoint().expect(201);
      expect(res.body).toMatchObject({
        type: 'TELEGRAM',
        url: null,
        telegramChatId: CHAT_ID,
        rateLimitPerSecond: 1,
      });
      expect(JSON.stringify(res.body)).not.toContain(BOT_TOKEN);

      const got = await api
        .http()
        .get(`/v1/endpoints/${res.body.id}`)
        .set(auth)
        .expect(200);
      const list = await api.http().get('/v1/endpoints').set(auth).expect(200);
      expect(JSON.stringify([got.body, list.body])).not.toContain(BOT_TOKEN);
    });

    it('accepts @channelusername chat IDs and a custom rate limit', async () => {
      const res = await api
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({
          type: 'TELEGRAM',
          telegram: { botToken: BOT_TOKEN, chatId: '@hookrelay_alerts' },
          rateLimitPerSecond: 5,
        })
        .expect(201);
      expect(res.body).toMatchObject({
        telegramChatId: '@hookrelay_alerts',
        rateLimitPerSecond: 5,
      });
    });

    it.each([
      ['no telegram config', { type: 'TELEGRAM' }],
      [
        'malformed bot token',
        { type: 'TELEGRAM', telegram: { botToken: 'nope', chatId: CHAT_ID } },
      ],
      [
        'malformed chat ID',
        {
          type: 'TELEGRAM',
          telegram: { botToken: BOT_TOKEN, chatId: 'my chat' },
        },
      ],
      [
        'unknown field inside telegram',
        {
          type: 'TELEGRAM',
          telegram: { botToken: BOT_TOKEN, chatId: CHAT_ID, x: 1 },
        },
      ],
      [
        'a url on a TELEGRAM endpoint',
        {
          type: 'TELEGRAM',
          url: 'https://example.com',
          telegram: { botToken: BOT_TOKEN, chatId: CHAT_ID },
        },
      ],
      [
        'telegram config on an HTTP endpoint',
        {
          url: 'https://example.com',
          telegram: { botToken: BOT_TOKEN, chatId: CHAT_ID },
        },
      ],
      ['unknown type', { type: 'SMS', url: 'https://example.com' }],
    ])('rejects %s with 400', async (_label, body) => {
      await api.http().post('/v1/endpoints').set(auth).send(body).expect(400);
    });

    // An array of valid configs would pass @ValidateNested, and an empty one
    // passes it too.
    it.each([
      ['an empty array', []],
      ['an array of one', [{ botToken: BOT_TOKEN, chatId: '-42' }]],
    ])(
      'rejects a PATCH where telegram is %s with 400',
      async (_label, value) => {
        const { body } = await createTelegramEndpoint().expect(201);
        await api
          .http()
          .patch(`/v1/endpoints/${body.id}`)
          .set(auth)
          .send({ telegram: value })
          .expect(400);
      },
    );

    it('can change the chat, but not give a TELEGRAM endpoint a url', async () => {
      const { body } = await createTelegramEndpoint().expect(201);
      const res = await api
        .http()
        .patch(`/v1/endpoints/${body.id}`)
        .set(auth)
        .send({ telegram: { botToken: BOT_TOKEN, chatId: '-42' } })
        .expect(200);
      expect(res.body.telegramChatId).toBe('-42');
      await api
        .http()
        .patch(`/v1/endpoints/${body.id}`)
        .set(auth)
        .send({ url: 'https://example.com' })
        .expect(400);
    });
  });

  describe('delivering', () => {
    it('sends the event as a sendMessage call to the configured chat', async () => {
      await createTelegramEndpoint().expect(201);
      const event = await sendEvent({ orderId: 1001, amount: 4999 });
      const delivery = await settled(event.id);
      // Compare with the stored event: Postgres jsonb doesn't keep key order.
      const stored = await api.prisma.event.findUniqueOrThrow({
        where: { id: event.id },
      });

      expect(delivery.status).toBe('SUCCEEDED');
      expect(telegram.requests).toHaveLength(1);
      const request = telegram.requests[0];
      expect(request.path).toBe(`/bot${BOT_TOKEN}/sendMessage`);
      expect(JSON.parse(request.rawBody)).toEqual({
        chat_id: CHAT_ID,
        text: formatTelegramMessage(stored),
        disable_web_page_preview: true,
      });
      expect(request.headers['webhook-signature']).toBeUndefined();
    });

    it("records Telegram's reason when it refuses (chat not found: permanent)", async () => {
      await createTelegramEndpoint().expect(201);
      telegram.respondWith({
        status: 400,
        body: '{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}',
      });
      const delivery = await settled((await sendEvent()).id);
      expect(delivery).toMatchObject({ status: 'FAILED', attemptCount: 1 });
      expect(delivery.attempts[0]).toMatchObject({
        outcome: 'PERMANENT_FAILURE',
        statusCode: 400,
        responseBody: expect.stringContaining('chat not found'),
      });
    });

    // Telegram says how long to wait in the body; the header counts too.
    it.each([
      ['body', { body: '{"ok":false,"parameters":{"retry_after":1}}' }],
      ['header', { headers: { 'retry-after': '1' } }],
    ])(
      'waits as long as a 429 asks in its %s, then retries',
      async (_, asked) => {
        await createTelegramEndpoint({ rateLimitPerSecond: 100 }).expect(201);
        let calls = 0;
        telegram.respondWith(() =>
          ++calls === 1 ? { status: 429, ...asked } : telegramOk,
        );
        const delivery = await settled((await sendEvent()).id);
        expect(delivery.status).toBe('SUCCEEDED');
        expect(delivery.attempts.map((a) => a.outcome)).toEqual([
          'RETRYABLE_FAILURE',
          'SUCCESS',
        ]);
        // It asked for a second and got at least that, though the schedule alone
        // would have retried within 50 ms.
        const [first, second] = telegram.requests;
        expect(
          second.receivedAt.getTime() - first.receivedAt.getTime(),
        ).toBeGreaterThanOrEqual(1000);
      },
    );

    // Disabling on 410 is a rule for HTTP endpoints, where the URL is the
    // receiver's own. Telegram's URL is ours.
    it('does not disable a Telegram endpoint on 410', async () => {
      const { body } = await createTelegramEndpoint().expect(201);
      telegram.respondWith({ status: 410 });
      const delivery = await settled((await sendEvent()).id);
      expect(delivery).toMatchObject({ status: 'FAILED', attemptCount: 1 });
      const endpoint = await api.prisma.endpoint.findUniqueOrThrow({
        where: { id: body.id },
      });
      expect(endpoint).toMatchObject({ enabled: true, consecutiveFailures: 1 });
    });

    it('fans out to HTTP and Telegram endpoints alike', async () => {
      await createTelegramEndpoint().expect(201);
      await api
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: `${telegram.url}/plain-http-hook` })
        .expect(201);
      const event = await sendEvent();
      await waitFor(async () => {
        const done = await api.prisma.delivery.count({
          where: { eventId: event.id, status: 'SUCCEEDED' },
        });
        return done === 2;
      });
      expect(telegram.requests.map((r) => r.path).sort()).toEqual(
        [`/bot${BOT_TOKEN}/sendMessage`, '/plain-http-hook'].sort(),
      );
    });
  });
});
