import { TestingModule } from '@nestjs/testing';
import { Webhook } from 'standardwebhooks';
import { verifyWebhook } from '../src/signing/signature.js';
import { canonicalJson } from './helpers/canonical-json.js';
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

/**
 * #41: the payload is stored, fingerprinted and delivered exactly as JSON.parse
 * produced it. Keys that share a name with a member of Object.prototype used to
 * vanish on the way in (with a 202 and no error anywhere). The one exception,
 * by design, is `__proto__`: Prisma cannot store it, so it is refused with a
 * 400 (see unstorable-input.e2e-spec.ts) instead of vanishing.
 */
describe('Payload fidelity', () => {
  let ctx: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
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
    auth = appAuth((await createApplication(ctx)).apiKey);
  });
  afterAll(async () => {
    await worker.close();
    await ctx.app.close();
    await receiver.close();
    await flushTestRedis();
  });

  /** Every key that is also a name on Object.prototype. */
  const PROTOTYPE_KEYS = [
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'toLocaleString',
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
  ];

  /** `"key":"<where>-<index>",...` for every key: the value tells where a key came from. */
  const members = (where: string) =>
    PROTOTYPE_KEYS.map(
      (key, index) => `${JSON.stringify(key)}:"${where}-${index}"`,
    ).join(',');

  /**
   * The special keys at the top level, nested twice, inside an array and inside
   * an array in an array. Raw JSON text, so it reaches the server as written.
   */
  const payloadText = `{${members('top')},"plain":1,"nested":{${members('nested')},"deeper":{${members('deeper')}}},"list":[{${members('in-array')}},[{${members('array-in-array')}}]]}`;

  const post = (rawBody: string, headers: Record<string, string> = {}) =>
    ctx
      .http()
      .post('/v1/events')
      .set(auth)
      .set('content-type', 'application/json')
      .set(headers)
      .send(rawBody);

  const eventBody = (payload: string) =>
    `{"eventType":"a.b","payload":${payload}}`;

  /** The stored jsonb as text: what is really in the table, without Prisma reading it back. */
  const storedPayload = async (): Promise<unknown> => {
    const rows = await ctx.prisma.$queryRaw<
      { payload: string }[]
    >`select payload::text as payload from events`;
    expect(rows).toHaveLength(1);
    return JSON.parse(rows[0].payload);
  };

  describe('ingestion', () => {
    it('keeps keys named like Object.prototype members, at any depth and inside arrays', async () => {
      const sent: unknown = JSON.parse(payloadText);

      const res = await post(eventBody(payloadText)).expect(202);
      expect(canonicalJson(res.body.payload)).toBe(canonicalJson(sent));
      expect(canonicalJson(await storedPayload())).toBe(canonicalJson(sent));

      const read = await ctx
        .http()
        .get(`/v1/events/${res.body.id}`)
        .set(auth)
        .expect(200);
      expect(canonicalJson(read.body.payload)).toBe(canonicalJson(sent));
    });
  });

  describe('delivery', () => {
    const createEndpoint = async () =>
      (
        await ctx
          .http()
          .post('/v1/endpoints')
          .set(auth)
          .send({ url: `${receiver.url}/hook` })
          .expect(201)
      ).body as { id: string; secret: string };

    /** Waits until the event's only delivery is finished, then returns it. */
    const finishedDelivery = (eventId: string) =>
      waitFor(async () => {
        const delivery = await ctx.prisma.delivery.findFirst({
          where: { eventId, status: { not: 'PENDING' } },
        });
        return delivery ?? undefined;
      });

    it('delivers the payload exactly as sent, under a signature that verifies', async () => {
      const endpoint = await createEndpoint();
      const sent: unknown = JSON.parse(payloadText);

      const event = (await post(eventBody(payloadText)).expect(202)).body;
      expect((await finishedDelivery(event.id)).status).toBe('SUCCEEDED');

      expect(receiver.requests).toHaveLength(1);
      const { headers, rawBody } = receiver.requests[0];
      // The receiver checks the signature over the exact bytes it got, then parses them.
      const verified = verifyWebhook(endpoint.secret, headers, rawBody) as {
        id: string;
        data: unknown;
      };
      expect(
        new Webhook(endpoint.secret).verify(
          rawBody,
          headers as Record<string, string>,
        ),
      ).toBeDefined();
      expect(verified.id).toBe(event.id);
      expect(canonicalJson(verified.data)).toBe(canonicalJson(sent));
      expect(rawBody).toContain('"constructor":"top-0"');
      expect(rawBody).toContain('"prototype":"top-1"');
    });
  });

  describe('Idempotency-Key', () => {
    const withConstructor = (value: string) =>
      eventBody(`{"constructor":"${value}"}`);

    it('tells two requests apart that differ only in a "constructor" key', async () => {
      const headers = { 'Idempotency-Key': 'f1' };
      await post(withConstructor('Ferrari'), headers).expect(202);

      await post(withConstructor('McLaren'), headers).expect(422);
      await post(eventBody('{}'), headers).expect(422);
      expect(await ctx.prisma.event.count()).toBe(1);
    });

    it('still replays an identical request', async () => {
      const headers = { 'Idempotency-Key': 'f1' };
      const first = await post(withConstructor('Ferrari'), headers).expect(202);
      const again = await post(withConstructor('Ferrari'), headers).expect(200);
      expect(again.body.id).toBe(first.body.id);
      expect(again.headers['idempotent-replayed']).toBe('true');
    });
  });
});
