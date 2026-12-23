import { jest } from '@jest/globals';
import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TestingModule, TestingModuleBuilder } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { randomBytes } from 'node:crypto';
import { encrypt } from '../src/crypto/secret-box.js';
import { SecretCipher } from '../src/crypto/secret-cipher.js';
import { Reconciler } from '../src/delivery/reconciler.js';
import { DELIVERY_QUEUE } from '../src/queue/queue.constants.js';
import { REDIS } from '../src/redis/redis.module.js';
import { verifyWebhook } from '../src/signing/signature.js';
import { generateEndpointSecret } from '../src/signing/secret.js';
import { configWith } from './helpers/config-override.js';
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
import { FAKE_TELEGRAM_PORT, TEST_ENV } from './test-env.js';

/** The key every test process has (test-env.ts). */
const CURRENT_KEY = Buffer.from(TEST_ENV.SECRETS_ENCRYPTION_KEY, 'base64');
/** Configured below as SECRETS_ENCRYPTION_KEY_PREVIOUS: a key being rotated out. */
const PREVIOUS_KEY = randomBytes(32);
/** Configured nowhere: what it encrypted can't be read. */
const UNKNOWN_KEY = randomBytes(32);

const BOT_TOKEN = '123456789:AAHfakeTokenForTestsOnly_abcdefghij';
const telegramOk = { status: 200, body: '{"ok":true}' };

describe('Secrets encrypted at rest', () => {
  let api: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  let telegram: MockReceiver; // plays api.telegram.org
  let auth: { Authorization: string };
  let applicationId: string;

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    telegram = await MockReceiver.start(FAKE_TELEGRAM_PORT);
    const withPreviousKey = (builder: TestingModuleBuilder) =>
      builder.overrideProvider(ConfigService).useValue(
        configWith({
          SECRETS_ENCRYPTION_KEY_PREVIOUS: PREVIOUS_KEY.toString('base64'),
        }),
      );
    api = await createTestApp(withPreviousKey);
    worker = await createTestWorker(withPreviousKey);
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    receiver.reset();
    telegram.reset();
    telegram.respondWith(telegramOk);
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

  const createEndpoint = async (body: Record<string, unknown> = {}) =>
    (
      await api
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: `${receiver.url}/hook`, ...body })
        .expect(201)
    ).body as { id: string; secret: string };

  const createTelegramEndpoint = (extra: Record<string, unknown> = {}) =>
    createEndpoint({
      url: undefined,
      type: 'TELEGRAM',
      telegram: { botToken: BOT_TOKEN, chatId: '-1001234567890' },
      ...extra,
    });

  /** Writes columns directly, the way they would be after some history. */
  const setColumns = (id: string, data: Record<string, unknown>) =>
    api.prisma.endpoint.update({ where: { id }, data });

  const sealed = (value: string, key = CURRENT_KEY) =>
    encrypt(value, key, applicationId);

  const inOneHour = () => new Date(Date.now() + 3_600_000);

  const sendEvent = async () =>
    (
      await api
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType: 'order.paid', payload: { n: 1 } })
        .expect(202)
    ).body as { id: string };

  const settled = (eventId: string) =>
    waitFor(async () => {
      const delivery = await api.prisma.delivery.findFirst({
        where: { eventId, status: { not: 'PENDING' } },
      });
      return delivery ?? undefined;
    });

  const deliveryOf = (eventId: string) =>
    api.prisma.delivery.findFirstOrThrow({
      where: { eventId },
      include: { attempts: true },
    });

  /** Checks a request the way a receiver holding `secret` would. */
  const verifiesWith = (secret: string) => {
    const { headers, rawBody } = receiver.requests[0];
    verifyWebhook(secret, headers, rawBody);
  };

  describe('the worker', () => {
    it('signs with the decrypted secret', async () => {
      const endpoint = await createEndpoint();
      await setColumns(endpoint.id, { secret: sealed(endpoint.secret) });

      await settled((await sendEvent()).id);

      expect(receiver.requests).toHaveLength(1);
      expect(() => verifiesWith(endpoint.secret)).not.toThrow();
    });

    it('signs with both decrypted secrets during a rotation overlap', async () => {
      const endpoint = await createEndpoint();
      const newSecret = generateEndpointSecret();
      await setColumns(endpoint.id, {
        secret: sealed(newSecret),
        previousSecret: sealed(endpoint.secret),
        previousSecretExpiresAt: inOneHour(),
      });

      await settled((await sendEvent()).id);

      expect(() => verifiesWith(newSecret)).not.toThrow();
      expect(() => verifiesWith(endpoint.secret)).not.toThrow();
    });

    it('reads what the previous key encrypted', async () => {
      const endpoint = await createEndpoint();
      await setColumns(endpoint.id, {
        secret: sealed(endpoint.secret, PREVIOUS_KEY),
      });

      await settled((await sendEvent()).id);

      expect(() => verifiesWith(endpoint.secret)).not.toThrow();
    });

    it('still signs with a plain secret written before encryption', async () => {
      const endpoint = await createEndpoint();
      const plain = generateEndpointSecret();
      await setColumns(endpoint.id, { secret: plain });

      await settled((await sendEvent()).id);

      expect(() => verifiesWith(plain)).not.toThrow();
    });

    it('sends to Telegram with the decrypted bot token', async () => {
      const endpoint = await createTelegramEndpoint();
      await setColumns(endpoint.id, { telegramBotToken: sealed(BOT_TOKEN) });

      const delivery = await settled((await sendEvent()).id);

      expect(delivery.status).toBe('SUCCEEDED');
      expect(telegram.requests.map((r) => r.path)).toEqual([
        `/bot${BOT_TOKEN}/sendMessage`,
      ]);
    });

    it('does not need the signing secret of a Telegram endpoint, which signs nothing', async () => {
      const endpoint = await createTelegramEndpoint();
      await setColumns(endpoint.id, {
        secret: sealed('whsec_dGVzdA==', UNKNOWN_KEY),
        telegramBotToken: sealed(BOT_TOKEN),
      });

      const delivery = await settled((await sendEvent()).id);

      expect(delivery.status).toBe('SUCCEEDED');
    });

    it('does not need a previous secret whose overlap is over, even an unreadable one', async () => {
      const endpoint = await createEndpoint();
      await setColumns(endpoint.id, {
        secret: sealed(endpoint.secret),
        previousSecret: sealed('whsec_dGVzdA==', UNKNOWN_KEY),
        previousSecretExpiresAt: new Date(Date.now() - 1000),
      });

      const delivery = await settled((await sendEvent()).id);

      expect(delivery.status).toBe('SUCCEEDED');
    });
  });

  /**
   * A fault in our configuration or our data, not the receiver's: nothing is
   * sent, nothing is counted against the tenant, and the delivery waits.
   */
  describe('a secret that cannot be decrypted', () => {
    const queue = () => worker.get<Queue>(getQueueToken(DELIVERY_QUEUE));
    const attemptJob = async (eventId: string) =>
      queue().getJob(`${(await deliveryOf(eventId)).id}_1`);
    /** The job, once the worker has set it aside to wait for the `times`th time. */
    const held = async (eventId: string, times = 1) => {
      await waitFor(async () => {
        const job = await attemptJob(eventId);
        return job?.data.decryptFailures === times && job.isDelayed();
      });
      // Read it again: the copy above may be from before it was put back.
      return (await attemptJob(eventId))!;
    };
    /**
     * BullMQ stores a job's wait as (when it should run) - (now), and a few
     * milliseconds pass between the processor choosing the wait and that sum.
     */
    const CLOCK_SLACK_MS = 100;

    const spyOnLoggerError = () =>
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    let errors: ReturnType<typeof spyOnLoggerError>;
    beforeEach(() => {
      errors = spyOnLoggerError();
    });
    afterEach(() => {
      errors.mockRestore();
    });

    const expectNothingSentOrCounted = async (
      eventId: string,
      endpointId: string,
    ) => {
      expect([...receiver.requests, ...telegram.requests]).toEqual([]);
      const delivery = await deliveryOf(eventId);
      expect(delivery).toMatchObject({
        status: 'PENDING',
        attemptCount: 0,
        lastError: null,
        completedAt: null,
      });
      expect(delivery.attempts).toEqual([]);
      expect(
        await api.prisma.endpoint.findUniqueOrThrow({
          where: { id: endpointId },
        }),
      ).toMatchObject({ enabled: true, consecutiveFailures: 0 });
    };

    it.each([
      [
        'the signing secret',
        async () => {
          const endpoint = await createEndpoint();
          await setColumns(endpoint.id, {
            secret: sealed(endpoint.secret, UNKNOWN_KEY),
          });
          return endpoint;
        },
      ],
      [
        'the previous secret of a rotation still in its overlap',
        async () => {
          const endpoint = await createEndpoint();
          await setColumns(endpoint.id, {
            secret: sealed(endpoint.secret),
            previousSecret: sealed('whsec_dGVzdA==', UNKNOWN_KEY),
            previousSecretExpiresAt: inOneHour(),
          });
          return endpoint;
        },
      ],
      [
        'a secret copied from another application',
        async () => {
          const endpoint = await createEndpoint();
          await setColumns(endpoint.id, {
            secret: encrypt(endpoint.secret, CURRENT_KEY, 'someone-else'),
          });
          return endpoint;
        },
      ],
      [
        'a Telegram bot token',
        async () => {
          const endpoint = await createTelegramEndpoint();
          await setColumns(endpoint.id, {
            telegramBotToken: sealed(BOT_TOKEN, UNKNOWN_KEY),
          });
          return endpoint;
        },
      ],
    ])(
      'sends nothing and counts nothing against the tenant: %s',
      async (_what, createBroken) => {
        const endpoint = await createBroken();
        const { id: eventId } = await sendEvent();

        const job = await held(eventId);

        await expectNothingSentOrCounted(eventId, endpoint.id);
        expect(job.attemptsMade).toBe(0); // no BullMQ retry used either
        // Waiting, not spinning: at least half of the first 5 s.
        expect(job.delay).toBeGreaterThanOrEqual(2_500 - CLOCK_SLACK_MS);
        // The job is still in Redis, so the reconciler leaves it alone.
        expect(await worker.get(Reconciler).reconcile(inOneHour())).toBe(0);
      },
    );

    it('takes no rate-limit token for it', async () => {
      const endpoint = await createEndpoint({ rateLimitPerSecond: 1 });
      await setColumns(endpoint.id, {
        secret: sealed(endpoint.secret, UNKNOWN_KEY),
      });

      await held((await sendEvent()).id);

      const redis = worker.get<Redis>(REDIS);
      expect(await redis.keys(`hookrelay:ratelimit:${endpoint.id}:*`)).toEqual(
        [],
      );
    });

    it('logs it as an error with ids only', async () => {
      const endpoint = await createEndpoint();
      const unreadable = sealed(endpoint.secret, UNKNOWN_KEY);
      await setColumns(endpoint.id, { secret: unreadable });
      const { id: eventId } = await sendEvent();

      await held(eventId);

      const calls = errors.mock.calls.filter(([, message]) =>
        String(message).includes('cannot be decrypted'),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toEqual({
        deliveryId: (await deliveryOf(eventId)).id,
        attempt: 1,
        endpointId: endpoint.id,
        applicationId,
        decryptFailures: 1,
        retryInMs: expect.any(Number),
      });
      const logged = JSON.stringify(errors.mock.calls);
      for (const leak of [
        endpoint.secret,
        unreadable,
        TEST_ENV.SECRETS_ENCRYPTION_KEY,
        UNKNOWN_KEY.toString('base64'),
      ]) {
        expect(logged).not.toContain(leak);
      }
    });

    it('waits longer each time, and delivers once it can read the secret', async () => {
      const endpoint = await createEndpoint();
      await setColumns(endpoint.id, {
        secret: sealed(endpoint.secret, UNKNOWN_KEY),
      });
      const { id: eventId } = await sendEvent();

      const first = await held(eventId);
      await first.promote(); // as if the pause were over
      const second = await held(eventId, 2);
      // Half of 10 s, at least.
      expect(second.delay).toBeGreaterThanOrEqual(5_000 - CLOCK_SLACK_MS);

      // The operator fixes the data (or the key), and the pause ends.
      await setColumns(endpoint.id, { secret: sealed(endpoint.secret) });
      await second.promote();

      const delivery = await settled(eventId);
      expect(delivery).toMatchObject({ status: 'SUCCEEDED', attemptCount: 1 });
      expect(receiver.requests).toHaveLength(1);
      expect(() => verifiesWith(endpoint.secret)).not.toThrow();
    });
  });

  describe('the API', () => {
    const cipher = new SecretCipher(TEST_ENV.SECRETS_ENCRYPTION_KEY);
    const open = (stored: string) => cipher.decrypt(stored, applicationId);

    /** The three columns exactly as Postgres holds them. */
    const stored = async (id: string) => {
      const [row] = await api.prisma.$queryRaw<
        {
          secret: string;
          previous_secret: string | null;
          telegram_bot_token: string | null;
        }[]
      >`SELECT secret, previous_secret, telegram_bot_token
        FROM endpoints WHERE id = ${id}`;
      return row;
    };
    /** The random part of a whsec_ secret, or the token: must appear nowhere. */
    const expectNotStored = async (id: string, ...values: string[]) => {
      const row = JSON.stringify(await stored(id));
      for (const value of values) {
        expect(row).not.toContain(value.replace(/^whsec_/, ''));
      }
    };
    const rotate = async (id: string) =>
      (
        await api
          .http()
          .post(`/v1/endpoints/${id}/secret/rotate`)
          .set(auth)
          .expect(200)
      ).body as { secret: string };
    const getSecret = (id: string) =>
      api.http().get(`/v1/endpoints/${id}/secret`).set(auth);

    it('encrypts the secret on create, and gives it back', async () => {
      const endpoint = await createEndpoint();

      expect(endpoint.secret).toMatch(/^whsec_/);
      const { secret } = await stored(endpoint.id);
      expect(secret).toMatch(/^enc:v1:/);
      expect(open(secret)).toBe(endpoint.secret);
      await expectNotStored(endpoint.id, endpoint.secret);
      const res = await getSecret(endpoint.id).expect(200);
      expect(res.body).toEqual({ secret: endpoint.secret });
    });

    it('encrypts the bot token on create and on PATCH, and sends with the new one', async () => {
      const endpoint = await createTelegramEndpoint();
      const created = await stored(endpoint.id);
      expect(open(created.telegram_bot_token!)).toBe(BOT_TOKEN);
      await expectNotStored(endpoint.id, BOT_TOKEN, endpoint.secret);

      const newToken = '987654321:AAHanotherFakeToken_0123456789abcd';
      await api
        .http()
        .patch(`/v1/endpoints/${endpoint.id}`)
        .set(auth)
        .send({ telegram: { botToken: newToken, chatId: '-42' } })
        .expect(200);

      const patched = await stored(endpoint.id);
      expect(patched.telegram_bot_token).toMatch(/^enc:v1:/);
      expect(open(patched.telegram_bot_token!)).toBe(newToken);
      await expectNotStored(endpoint.id, BOT_TOKEN, newToken);
      await settled((await sendEvent()).id);
      expect(telegram.requests.map((r) => r.path)).toEqual([
        `/bot${newToken}/sendMessage`,
      ]);
    });

    it('encrypts the new secret on rotation, and both sign during the overlap', async () => {
      const endpoint = await createEndpoint();
      const before = await stored(endpoint.id);

      const { secret: rotated } = await rotate(endpoint.id);

      const after = await stored(endpoint.id);
      expect(after.secret).toMatch(/^enc:v1:/);
      expect(open(after.secret)).toBe(rotated);
      // The old one moved over inside the UPDATE, as it was stored.
      expect(after.previous_secret).toBe(before.secret);
      await expectNotStored(endpoint.id, endpoint.secret, rotated);
      await settled((await sendEvent()).id);
      expect(() => verifiesWith(rotated)).not.toThrow();
      expect(() => verifiesWith(endpoint.secret)).not.toThrow();
    });

    it('reads and rotates a secret written before encryption', async () => {
      const endpoint = await createEndpoint();
      const plain = generateEndpointSecret();
      await setColumns(endpoint.id, { secret: plain });
      expect((await getSecret(endpoint.id).expect(200)).body).toEqual({
        secret: plain,
      });

      const { secret: rotated } = await rotate(endpoint.id);

      const after = await stored(endpoint.id);
      expect(after.secret).toMatch(/^enc:v1:/);
      expect(open(after.secret)).toBe(rotated);
      expect(after.previous_secret).toBe(plain); // secrets:encrypt converts it
      await settled((await sendEvent()).id);
      expect(() => verifiesWith(rotated)).not.toThrow();
      expect(() => verifiesWith(plain)).not.toThrow();
    });

    describe('a secret it cannot decrypt', () => {
      const spyOnLoggerError = () =>
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
      let errors: ReturnType<typeof spyOnLoggerError>;
      beforeEach(() => {
        errors = spyOnLoggerError();
      });
      afterEach(() => {
        errors.mockRestore();
      });

      /** The answer tells the caller nothing; the log tells the operator. */
      const expectRefused = async (id: string, ...secrets: string[]) => {
        const res = await getSecret(id).expect(500);

        expect(Object.keys(res.body).sort()).toEqual(['message', 'statusCode']);
        expect(res.body.message).toMatch(/^internal server error$/i);
        expect(errors.mock.calls).toEqual([
          [
            { applicationId, endpointId: id },
            expect.stringContaining('SECRETS_ENCRYPTION_KEY'),
          ],
        ]);
        const said = JSON.stringify([res.body, errors.mock.calls]);
        for (const secret of secrets) expect(said).not.toContain(secret);
      };

      it('answers 500 for one encrypted with an unknown key', async () => {
        const endpoint = await createEndpoint();
        const unreadable = sealed(endpoint.secret, UNKNOWN_KEY);
        await setColumns(endpoint.id, { secret: unreadable });

        await expectRefused(endpoint.id, endpoint.secret, unreadable);
      });

      it("does not give one application another's secret, copied into its endpoint", async () => {
        const mine = await createEndpoint();
        const other = appAuth((await createApplication(api, 'Other')).apiKey);
        const theirs = (
          await api
            .http()
            .post('/v1/endpoints')
            .set(other)
            .send({ url: `${receiver.url}/theirs` })
            .expect(201)
        ).body as { id: string; secret: string };

        // What someone who can write to the database could try.
        await api.prisma.$executeRaw`
          UPDATE endpoints
          SET secret = (SELECT secret FROM endpoints WHERE id = ${theirs.id})
          WHERE id = ${mine.id}`;

        await expectRefused(mine.id, theirs.secret);
      });
    });
  });
});
