import type { Test as Request } from 'supertest';
import { EventsService } from '../src/events/events.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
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

  /** Well-formed, and nothing has it: how an ID that does not exist looks. */
  const UNKNOWN_ID = `c${'0'.repeat(24)}`;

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

  describe('a malformed ID in the path', () => {
    /** Nothing that can be an ID of ours. Already URL-encoded, ready to go into a path. */
    const MALFORMED_IDS: [string, string][] = [
      ['a NUL', '%00'],
      ['a NUL inside a plausible ID', `c${'a'.repeat(10)}%00${'a'.repeat(13)}`],
      ['several NULs', '%00%00%00'],
      ['an encoded slash', 'a%2Fb'],
      ['a dot', 'a.b'],
      ['an encoded percent sign', '%25'],
      ['an SQL fragment', encodeURIComponent("' OR 1=1 --")],
      ['a space', '%20'],
      ['non-ASCII text', encodeURIComponent('日本語')],
      ['an emoji', encodeURIComponent('🚀')],
      ['a very long ID', 'a'.repeat(5000)],
    ];

    /** Plausible IDs that nothing has: they take the normal way to a 404. */
    const UNKNOWN_IDS = [
      UNKNOWN_ID,
      'c123',
      `c${'a'.repeat(25)}`,
      `c${'A'.repeat(24)}`,
      '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      'does-not-exist',
      'row01',
    ];

    type Call = (ids: { id: string; endpointId: string }) => Request;
    interface Route {
      label: string;
      /** Which of the two IDs in the route is the one under test. */
      param: 'id' | 'endpointId';
      call: Call;
    }
    const route = (
      label: string,
      param: Route['param'],
      call: Call,
    ): Route => ({ label, param, call });

    const http = () => ctx.http();
    const app = (request: Request) => request.set(auth);
    const admin = (request: Request) => request.set(adminAuth);

    // Every route with an ID in its path: events, endpoints, applications
    // (admin), replays included.
    const routes: Route[] = [
      route('GET /v1/events/:id', 'id', ({ id }) =>
        app(http().get(`/v1/events/${id}`)),
      ),
      route('GET /v1/events/:id/attempts', 'id', ({ id }) =>
        app(http().get(`/v1/events/${id}/attempts`)),
      ),
      route('POST /v1/events/:id/replay', 'id', ({ id }) =>
        app(http().post(`/v1/events/${id}/replay`)),
      ),
      route(
        'POST /v1/events/:id/endpoints/:endpointId/replay (the event ID)',
        'id',
        ({ id, endpointId }) =>
          app(http().post(`/v1/events/${id}/endpoints/${endpointId}/replay`)),
      ),
      route(
        'POST /v1/events/:id/endpoints/:endpointId/replay (the endpoint ID)',
        'endpointId',
        ({ id, endpointId }) =>
          app(http().post(`/v1/events/${id}/endpoints/${endpointId}/replay`)),
      ),
      route('GET /v1/endpoints/:id', 'id', ({ id }) =>
        app(http().get(`/v1/endpoints/${id}`)),
      ),
      route('GET /v1/endpoints/:id/secret', 'id', ({ id }) =>
        app(http().get(`/v1/endpoints/${id}/secret`)),
      ),
      route('POST /v1/endpoints/:id/secret/rotate', 'id', ({ id }) =>
        app(http().post(`/v1/endpoints/${id}/secret/rotate`)),
      ),
      route('GET /v1/endpoints/:id/deliveries', 'id', ({ id }) =>
        app(http().get(`/v1/endpoints/${id}/deliveries`)),
      ),
      route('PATCH /v1/endpoints/:id', 'id', ({ id }) =>
        app(http().patch(`/v1/endpoints/${id}`)).send({ enabled: false }),
      ),
      route('DELETE /v1/endpoints/:id', 'id', ({ id }) =>
        app(http().delete(`/v1/endpoints/${id}`)),
      ),
      route('GET /v1/applications/:id', 'id', ({ id }) =>
        admin(http().get(`/v1/applications/${id}`)),
      ),
      route('PATCH /v1/applications/:id', 'id', ({ id }) =>
        admin(http().patch(`/v1/applications/${id}`)).send({ name: 'Renamed' }),
      ),
      route('POST /v1/applications/:id/rotate-key', 'id', ({ id }) =>
        admin(http().post(`/v1/applications/${id}/rotate-key`)),
      ),
      route('DELETE /v1/applications/:id', 'id', ({ id }) =>
        admin(http().delete(`/v1/applications/${id}`)),
      ),
    ];

    /** The IDs of real resources, for the part of a route that is not under test. */
    let real: { id: string; endpointId: string };

    beforeEach(async () => {
      const endpointId = (
        await ctx
          .http()
          .post('/v1/endpoints')
          .set(auth)
          .send({ url: 'http://127.0.0.1:4000/hook' })
          .expect(201)
      ).body.id;
      const eventId = (await postEvent(eventBody('{}')).expect(202)).body.id;
      real = { id: eventId, endpointId };
    });

    it.each(routes.map((route) => [route.label, route] as const))(
      '%s answers 404, like an ID that does not exist',
      async (_label, route) => {
        const answers: string[] = [];
        for (const [what, malformed] of MALFORMED_IDS) {
          const res = await route.call({ ...real, [route.param]: malformed });
          if (res.status !== 404) answers.push(`${what}: ${res.status}`);
        }
        expect(answers).toEqual([]);

        // The same status as an ID that is plausible and unknown.
        for (const unknown of UNKNOWN_IDS) {
          const res = await route.call({ ...real, [route.param]: unknown });
          expect(res.status).toBe(404);
        }
      },
    );

    it('is answered 401 first, without credentials: the ID is not looked at', async () => {
      await ctx.http().get('/v1/events/%00').expect(401);
      await ctx.http().delete('/v1/endpoints/%00').expect(401);
      await ctx.http().get('/v1/applications/%00').expect(401);
      await ctx
        .http()
        .get('/v1/applications/%00')
        .set(auth) // an application's key is not the admin key
        .expect(401);
    });

    it('does not touch what is stored', async () => {
      await ctx.http().post(`/v1/events/%00/replay`).set(auth).expect(404);
      await ctx.http().delete('/v1/endpoints/%00').set(auth).expect(404);
      expect(await ctx.prisma.endpoint.count()).toBe(1);
      expect(await ctx.prisma.delivery.count()).toBe(1);
    });

    it('still serves every route for the IDs the service makes', async () => {
      const { id: applicationId } = await createApplication(ctx, 'Another');
      const ok = async (request: Request, status = 200) =>
        expect((await request).status).toBe(status);

      await ok(app(http().get(`/v1/events/${real.id}`)));
      await ok(app(http().get(`/v1/events/${real.id}/attempts`)));
      await ok(app(http().post(`/v1/events/${real.id}/replay`)), 202);
      await ok(
        app(
          http().post(
            `/v1/events/${real.id}/endpoints/${real.endpointId}/replay`,
          ),
        ),
        409, // the first delivery is still pending: it got as far as the route
      );
      await ok(app(http().get(`/v1/endpoints/${real.endpointId}`)));
      await ok(app(http().get(`/v1/endpoints/${real.endpointId}/secret`)));
      await ok(
        app(http().post(`/v1/endpoints/${real.endpointId}/secret/rotate`)),
      );
      await ok(app(http().get(`/v1/endpoints/${real.endpointId}/deliveries`)));
      await ok(
        app(http().patch(`/v1/endpoints/${real.endpointId}`)).send({
          enabled: false,
        }),
      );
      await ok(admin(http().get(`/v1/applications/${applicationId}`)));
      await ok(
        admin(http().patch(`/v1/applications/${applicationId}`)).send({
          name: 'Renamed',
        }),
      );
      await ok(
        admin(http().post(`/v1/applications/${applicationId}/rotate-key`)),
      );
      await ok(admin(http().delete(`/v1/applications/${applicationId}`)), 204);
      await ok(app(http().delete(`/v1/endpoints/${real.endpointId}`)), 204);
    });
  });

  describe('the safety net, for what validation misses', () => {
    let netCtx: TestContext;
    let netAuth: { Authorization: string };
    let applicationId = '';

    beforeAll(async () => {
      // Every route below answers with a real query that Postgres refuses, as
      // if a validation rule were missing, so the errors are the real ones.
      netCtx = await createTestApp((builder) =>
        builder.overrideProvider(EventsService).useFactory({
          inject: [PrismaService],
          factory: (prisma: PrismaService) => {
            const createEvent = (payload: object) =>
              prisma.event.create({
                data: { applicationId, eventType: 'a.b', payload },
              });
            return {
              // 22021: a NUL in text (Prisma code P2039)
              get: () => prisma.event.findFirst({ where: { id: '\u0000' } }),
              // 22P05: a NUL in jsonb (P2039)
              listAttempts: () => createEvent({ k: 'a\u0000b' }),
              // 22P02: an unpaired surrogate in jsonb (P2007)
              replayFailed: () => createEvent({ k: '\ud800' }),
              // 23503: a foreign key violation, which is the server's problem
              list: () =>
                prisma.delivery.create({
                  data: { eventId: UNKNOWN_ID, endpointId: UNKNOWN_ID },
                }),
            };
          },
        }),
      );
    });
    // After the suite-wide beforeEach, which empties the tables.
    beforeEach(async () => {
      const application = await createApplication(netCtx, 'Safety net');
      applicationId = application.id;
      netAuth = appAuth(application.apiKey);
    });
    afterAll(async () => {
      await netCtx.app.close();
    });

    it.each([
      ['a NUL in text', 'get', `/v1/events/${UNKNOWN_ID}`],
      ['a NUL in jsonb', 'get', `/v1/events/${UNKNOWN_ID}/attempts`],
      [
        'an unpaired surrogate in jsonb',
        'post',
        `/v1/events/${UNKNOWN_ID}/replay`,
      ],
    ] as const)(
      'answers 400, not 500, when Postgres refuses %s',
      async (_label, method, path) => {
        const res = await netCtx.http()[method](path).set(netAuth).expect(400);
        expect(res.body).toEqual({
          statusCode: 400,
          error: 'Bad Request',
          message: 'The request contains a value that cannot be stored',
        });
      },
    );

    it('still answers 500 for a database error that is not about the input', async () => {
      await netCtx.http().get('/v1/events').set(netAuth).expect(500);
    });
  });
});
