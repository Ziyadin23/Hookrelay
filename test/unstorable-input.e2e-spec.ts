import { canonicalJson } from './helpers/canonical-json.js';
import {
  adminAuth,
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { flushTestRedis } from './helpers/test-redis.js';

/**
 * #42: input that Postgres cannot store used to reach it and come back as a
 * 500. Producers retry on 5xx, so such an event was retried for ever and never
 * accepted. Everything here goes through the real HTTP pipeline and must be
 * answered with a 4xx that says what is wrong.
 */
describe('Input Postgres cannot store', () => {
  let ctx: TestContext;
  let auth: { Authorization: string };

  beforeAll(async () => {
    await flushTestRedis();
    ctx = await createTestApp();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    auth = appAuth((await createApplication(ctx)).apiKey);
  });
  afterAll(async () => {
    await ctx.app.close();
    await flushTestRedis();
  });

  /** Raw JSON text, so that escapes such as \u0000 and \ud800 reach the server as sent. */
  const postEvent = (rawBody: string, headers: Record<string, string> = {}) =>
    ctx
      .http()
      .post('/v1/events')
      .set(auth)
      .set('content-type', 'application/json')
      .set(headers)
      .send(rawBody);

  const eventBody = (payload: string) =>
    `{"eventType":"a.b","payload":${payload}}`;

  describe('an event payload', () => {
    it.each([
      [
        'a NUL in a string value',
        '{"name":"abc\\u0000def"}',
        'payload.name contains a NUL character (U+0000), which cannot be stored',
      ],
      [
        'a NUL in a key',
        '{"ab\\u0000c":1}',
        'the key "ab\\u0000c" of payload contains a NUL character (U+0000), which cannot be stored',
      ],
      [
        'a NUL deep in objects and arrays',
        '{"order":{"lines":[{"sku":"a"},{"sku":"b\\u0000"}]}}',
        'payload.order.lines[1].sku contains a NUL character (U+0000), which cannot be stored',
      ],
      [
        'an unpaired high surrogate (a cut-off emoji)',
        '{"k":"\\ud800"}',
        'payload.k contains an unpaired surrogate (U+D800), which cannot be stored',
      ],
      [
        'an unpaired low surrogate in an array',
        '{"list":["ok","x\\udc00y"]}',
        'payload.list[1] contains an unpaired surrogate (U+DC00), which cannot be stored',
      ],
      [
        'an unpaired surrogate in a key',
        '{"\\ud83d":1}',
        'the key "\\ud83d" of payload contains an unpaired surrogate (U+D83D), which cannot be stored',
      ],
      [
        'a number too large to represent',
        '{"price":1e999}',
        'payload.price is a number too large to represent',
      ],
      [
        'a negative number too large to represent, in an array',
        '{"items":[1,-1e999]}',
        'payload.items[1] is a number too large to represent',
      ],
      [
        'a number too large to represent, deep in objects and arrays',
        '{"a":{"b":[{"c":2e400}]}}',
        'payload.a.b[0].c is a number too large to represent',
      ],
      [
        'a "__proto__" key at the top level',
        '{"__proto__":{"polluted":true},"ok":1}',
        'the key "__proto__" of payload is not allowed',
      ],
      [
        'a "__proto__" key nested',
        '{"a":{"b":{"__proto__":"x"}}}',
        'the key "__proto__" of payload.a.b is not allowed',
      ],
      [
        'a "__proto__" key in an object inside an array',
        '{"list":[{"fine":1},{"__proto__":[1]}]}',
        'the key "__proto__" of payload.list[1] is not allowed',
      ],
    ])(
      'answers 400 for %s, and says where',
      async (_label, payload, message) => {
        const res = await postEvent(eventBody(payload)).expect(400);
        expect(res.body).toEqual({
          statusCode: 400,
          error: 'Bad Request',
          message: [message],
        });
      },
    );

    it('stores nothing for a refused event, and leaves its Idempotency-Key free', async () => {
      const headers = { 'Idempotency-Key': 'order-1' };
      await postEvent(eventBody('{"k":"\\u0000"}'), headers).expect(400);
      expect(await ctx.prisma.event.count()).toBe(0);

      await postEvent(eventBody('{"k":"fixed"}'), headers).expect(202);
      expect(await ctx.prisma.event.count()).toBe(1);
    });

    it('refuses a "__proto__" key instead of storing the payload without it, and pollutes no prototype', async () => {
      // Prisma cannot store that key (it would drop it silently), and it is the
      // classic prototype-pollution key for a receiver that merges the data.
      const objectPrototypeBefore = Object.getOwnPropertyNames(
        Object.prototype,
      ).sort();

      for (const payload of [
        '{"__proto__":{"polluted":true}}',
        '{"a":{"__proto__":{"__proto__":{"deep":true}}}}',
        '{"list":[{"__proto__":[1]}],"constructor":{"prototype":{"polluted":true}}}',
      ]) {
        await postEvent(eventBody(payload)).expect(400);
      }

      expect(await ctx.prisma.event.count()).toBe(0);
      expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(
        objectPrototypeBefore,
      );
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(([] as unknown as Record<string, unknown>).deep).toBeUndefined();
    });

    it('accepts the numbers JSON can hold, however large or small', async () => {
      const payload =
        '{"max":1.7976931348623157e308,"min":5e-324,"negativeZero":-0,"long":12345678901234567890,"tiny":1e-999,"list":[0,-1.5e300]}';
      const res = await postEvent(eventBody(payload)).expect(202);
      expect(canonicalJson(res.body.payload)).toBe(
        canonicalJson(JSON.parse(payload)),
      );
    });

    it('accepts text that looks risky but is storable, and returns it unchanged', async () => {
      const payload =
        '{"emoji 😀":"pair \\ud83d\\ude00 and 😀","control":"\\u0001\\u001f\\t\\n","separators":"\\u2028\\u2029","replacement":"\\ufffd","spelled out":"\\\\u0000 is only text","日本語":["значение"]}';
      const res = await postEvent(eventBody(payload)).expect(202);
      expect(canonicalJson(res.body.payload)).toBe(
        canonicalJson(JSON.parse(payload)),
      );
    });
  });

  describe('a deeply nested event payload', () => {
    /** `levels` containers in all: the payload object, then `levels - 1` arrays inside each other. */
    const arrayNesting = (levels: number) =>
      `{"x":${'['.repeat(levels - 1)}${']'.repeat(levels - 1)}}`;
    /** `levels` objects inside each other. */
    const objectNesting = (levels: number) =>
      `${'{"a":'.repeat(levels - 1)}{}${'}'.repeat(levels - 1)}`;

    it.each([
      ['arrays', arrayNesting],
      ['objects', objectNesting],
    ])(
      'is accepted at 64 levels of %s and refused at 65',
      async (_label, nest) => {
        await postEvent(eventBody(nest(64))).expect(202);

        const res = await postEvent(eventBody(nest(65))).expect(400);
        expect(res.body.message).toEqual([
          'payload must not be nested more than 64 levels deep',
        ]);
        expect(await ctx.prisma.event.count()).toBe(1);
      },
    );

    it.each([
      ['arrays', 100_000, arrayNesting], // ~200 KB of brackets
      ['objects', 40_000, objectNesting], // ~240 KB
    ])(
      'is refused with 400 at %s nested %i levels, which used to overflow the stack (500)',
      async (_label, levels, nest) => {
        const body = eventBody(nest(levels));
        expect(body.length).toBeLessThan(256 * 1024);

        const res = await postEvent(body).expect(400);
        expect(res.body.message).toEqual([
          'payload must not be nested more than 64 levels deep',
        ]);
      },
    );
  });

  describe('free-text fields', () => {
    const NUL_MESSAGE = (field: string) =>
      `${field} contains a NUL character (U+0000), which cannot be stored`;
    const SURROGATE_MESSAGE = (field: string) =>
      `${field} contains an unpaired surrogate (U+D83D), which cannot be stored`;
    /** An emoji cut in half, as when text is shortened by code units. */
    const cutOffEmoji = 'launch 🚀'.slice(0, -1);

    const createEndpoint = (body: Record<string, unknown>) =>
      ctx
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: 'http://127.0.0.1:4000/hook', ...body });

    describe('an application name', () => {
      it.each([
        ['a NUL', 'Acme\u0000Corp', NUL_MESSAGE('name')],
        ['a cut-off emoji', cutOffEmoji, SURROGATE_MESSAGE('name')],
      ])('refuses %s with 400 when creating', async (_label, name, message) => {
        const res = await ctx
          .http()
          .post('/v1/applications')
          .set(adminAuth)
          .send({ name })
          .expect(400);
        expect(res.body.message).toEqual([message]);
      });

      it.each([
        ['a NUL', 'Acme\u0000Corp', NUL_MESSAGE('name')],
        ['a cut-off emoji', cutOffEmoji, SURROGATE_MESSAGE('name')],
      ])('refuses %s with 400 when renaming', async (_label, name, message) => {
        const { id } = await createApplication(ctx, 'Before');
        const res = await ctx
          .http()
          .patch(`/v1/applications/${id}`)
          .set(adminAuth)
          .send({ name })
          .expect(400);
        expect(res.body.message).toEqual([message]);
        const unchanged = await ctx
          .http()
          .get(`/v1/applications/${id}`)
          .set(adminAuth)
          .expect(200);
        expect(unchanged.body.name).toBe('Before');
      });

      it('takes any storable name, emoji included', async () => {
        const res = await ctx
          .http()
          .post('/v1/applications')
          .set(adminAuth)
          .send({ name: 'Ünï 日本 🚀' })
          .expect(201);
        expect(res.body.name).toBe('Ünï 日本 🚀');
      });
    });

    describe('an endpoint', () => {
      it.each([
        ['a NUL', 'for the\u0000billing team', NUL_MESSAGE('description')],
        ['a cut-off emoji', cutOffEmoji, SURROGATE_MESSAGE('description')],
      ])(
        'refuses a description with %s (400)',
        async (_label, description, message) => {
          const created = await createEndpoint({ description }).expect(400);
          expect(created.body.message).toEqual([message]);

          const { id } = (await createEndpoint({}).expect(201)).body;
          const patched = await ctx
            .http()
            .patch(`/v1/endpoints/${id}`)
            .set(auth)
            .send({ description })
            .expect(400);
          expect(patched.body.message).toEqual([message]);
          expect(await ctx.prisma.endpoint.count()).toBe(1);
        },
      );

      it('refuses a url with a NUL (400), which the URL validator lets through', async () => {
        const url = 'http://127.0.0.1:4000/hook\u0000x';
        const created = await createEndpoint({ url }).expect(400);
        expect(created.body.message).toEqual([NUL_MESSAGE('url')]);

        const { id } = (await createEndpoint({}).expect(201)).body;
        const patched = await ctx
          .http()
          .patch(`/v1/endpoints/${id}`)
          .set(auth)
          .send({ url })
          .expect(400);
        expect(patched.body.message).toEqual([NUL_MESSAGE('url')]);
      });

      it('still takes an emoji in a description, and null to clear it', async () => {
        const { id, description } = (
          await createEndpoint({ description: 'Alerts 🚀' }).expect(201)
        ).body;
        expect(description).toBe('Alerts 🚀');
        const cleared = await ctx
          .http()
          .patch(`/v1/endpoints/${id}`)
          .set(auth)
          .send({ description: null })
          .expect(200);
        expect(cleared.body.description).toBeNull();
      });

      it('cannot be given a NUL through the fields that a pattern already pins down', async () => {
        const botToken = '123456789:AAHkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
        const telegram = (chatId: string, token = botToken) => ({
          type: 'TELEGRAM',
          telegram: { botToken: token, chatId },
        });
        for (const body of [
          telegram('-100123\u0000'),
          telegram('@channel\u0000'),
          telegram('-100123', `${botToken}\u0000`),
          { eventTypes: ['order.paid\u0000'] },
        ]) {
          await ctx
            .http()
            .post('/v1/endpoints')
            .set(auth)
            .send(body)
            .expect(400);
        }
      });
    });
  });
});
