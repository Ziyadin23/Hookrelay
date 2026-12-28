import { readFileSync } from 'node:fs';
import { ConfigService } from '@nestjs/config';
import { TestingModule } from '@nestjs/testing';
import type { Response } from 'supertest';
import { HealthController } from '../src/health/health.controller.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { INGEST_LIMITER_DEADLINE_MS } from '../src/rate-limit/ingest-rate-limiter.js';
import { configWith } from './helpers/config-override.js';
import { MockReceiver } from './helpers/mock-receiver.js';
import { differences, Schema } from './helpers/schema-differences.js';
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
import { PATIENT_LIMITER_DEADLINE_MS } from './test-env.js';

type Method = 'get' | 'post' | 'patch' | 'delete';

interface Operation {
  responses: Record<
    string,
    { content?: { 'application/json'?: { schema?: Schema } } }
  >;
}

/**
 * The committed document. CI's static job fails if it is not the one the built
 * app serves (`npm run openapi:check`).
 */
const document = JSON.parse(
  readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'),
) as {
  paths: Record<string, Partial<Record<Method, Operation>>>;
  components: { schemas: Record<string, Schema> };
};

const operations = Object.entries(document.paths).flatMap(([path, item]) =>
  (Object.entries(item) as [Method, Operation][]).map(
    ([method, operation]) => ({
      name: `${method.toUpperCase()} ${path}`,
      path,
      operation,
    }),
  ),
);

/** `METHOD /path status` of every operation answer that `filter` accepts. */
const answers = (
  filter: (status: string, schema: Schema | undefined) => boolean,
) =>
  operations.flatMap(({ name, operation }) =>
    Object.entries(operation.responses)
      .filter(([status, response]) =>
        filter(status, response.content?.['application/json']?.schema),
      )
      .map(([status]) => `${name} ${status}`),
  );

describe('docs/openapi.json', () => {
  it('has a schema for every success answer that has a body', () => {
    expect(
      answers(
        (status, schema) => status < '300' && status !== '204' && !schema,
      ),
    ).toEqual([]);
  });

  it('gives every error the same body, except the readiness check', () => {
    expect(
      answers(
        (status, schema) =>
          status >= '400' &&
          schema?.$ref !== '#/components/schemas/ErrorResponse',
      ),
    ).toEqual(['GET /health/ready 503']);
  });

  it('documents 401 on every route with a key, and 404 on every route with an ID', () => {
    const missing = operations.flatMap(({ name, path, operation }) => [
      ...(path.startsWith('/v1/') && !operation.responses['401']
        ? [`${name} 401`]
        : []),
      ...(path.includes('{') && !operation.responses['404']
        ? [`${name} 404`]
        : []),
    ]);

    expect(missing).toEqual([]);
  });
});

describe('the schema checker', () => {
  const schemas: Record<string, Schema> = {
    Item: {
      type: 'object',
      required: ['n'],
      properties: {
        n: { type: 'number', nullable: false },
        kind: { type: 'string', enum: ['a', 'b'] },
      },
    },
  };
  const list: Schema = {
    type: 'object',
    required: ['id', 'data'],
    properties: {
      id: { type: 'string', nullable: true },
      data: { type: 'array', items: { $ref: '#/components/schemas/Item' } },
      one: { allOf: [{ $ref: '#/components/schemas/Item' }] },
      anything: { type: 'object', additionalProperties: true },
      vague: { type: 'object' },
    },
  };

  it('accepts an answer that fits', () => {
    const answer = {
      id: null,
      data: [{ n: 1, kind: 'a' }],
      anything: { x: 1 },
    };

    expect(differences(list, answer, schemas, 'answer')).toEqual([]);
  });

  it('names every way an answer differs', () => {
    const answer = {
      data: [{ n: 'one', secret: 'x' }, { n: null }, { kind: 'z' }],
      one: { n: 1, secret: 'x' },
      vague: {},
      extra: 1,
    };

    expect(differences(list, answer, schemas, 'answer')).toEqual([
      'answer.id: missing',
      'answer.data[0].n: string, not number',
      'answer.data[0].secret: not documented',
      'answer.data[1].n: null',
      'answer.data[2].n: missing',
      'answer.data[2].kind: not one of a, b',
      'answer.one.secret: not documented',
      'answer.vague: no fields documented',
      'answer.extra: not documented',
    ]);
  });
});

/**
 * One application's life, through every route, with a real worker: each answer
 * must have exactly the documented fields, of the documented types.
 */
describe('what the routes answer', () => {
  let api: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  /** `METHOD /path status` of every answer that was checked. */
  const checked = new Set<string>();

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    api = await createTestApp();
    // Hours between attempts, so that a failed delivery waits to be retried by
    // hand.
    worker = await createTestWorker((b) =>
      b.overrideProvider(ConfigService).useValue(
        configWith({
          RETRY_SCHEDULE: '1000h,1000h',
          ENDPOINT_DISABLE_THRESHOLD: '100',
        }),
      ),
    );
    await resetDatabase(api.prisma, worker);
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await receiver.close();
    await flushTestRedis();
  });

  /** Compares an answer with what the document says for its status. */
  const verify = (method: Method, route: string, res: Response) => {
    const name = `${method.toUpperCase()} ${route} ${res.status}`;
    const response = document.paths[route]?.[method]?.responses[res.status];
    expect({ name, documented: response !== undefined }).toEqual({
      name,
      documented: true,
    });
    const schema = response?.content?.['application/json']?.schema;
    if (schema) {
      const { schemas } = document.components;
      expect(differences(schema, res.body, schemas, name)).toEqual([]);
    } else {
      expect({ name, body: res.text }).toEqual({ name, body: '' });
    }
    checked.add(name);
  };

  interface Call {
    /** The values for the `{...}` parts of the route. */
    params?: Record<string, string>;
    auth?: { Authorization: string };
    headers?: Record<string, string>;
    query?: Record<string, string | number>;
    body?: object;
    on?: TestContext;
  }

  /** Sends a request to a route, written as the document writes it. */
  const request = (
    method: Method,
    route: string,
    { params = {}, auth, headers, query, body, on = api }: Call = {},
  ) => {
    const url = route.replace(/\{(\w+)\}/g, (_, name: string) => params[name]);
    const call = on
      .http()
      [method](url)
      .set({ ...auth, ...headers })
      .query(query ?? {});
    return body === undefined ? call : call.send(body);
  };

  /** Calls a route, expects `status`, and compares the answer with the document. */
  const call = async (
    method: Method,
    route: string,
    status: number,
    options: Call = {},
  ) => {
    const res = await request(method, route, options);
    expect({ route, status: res.status }).toEqual({ route, status });
    verify(method, route, res);
    return res.body;
  };

  const attempted = (deliveryId: string) =>
    waitFor(async () => {
      const delivery = await api.prisma.delivery.findUniqueOrThrow({
        where: { id: deliveryId },
      });
      return delivery.attemptCount > 0;
    });

  const allFinished = () =>
    waitFor(
      async () =>
        (await api.prisma.delivery.count({
          where: { status: 'PENDING' },
        })) === 0,
    );

  it('has exactly the documented fields, for every route and success status', async () => {
    // An application, as its operator sets it up.
    const shop = await call('post', '/v1/applications', 201, {
      auth: adminAuth,
      body: { name: 'Shop' },
    });
    const auth = appAuth(shop.apiKey);
    const asAdmin = { auth: adminAuth, params: { id: shop.id } };
    await call('get', '/v1/applications/{id}', 200, asAdmin);
    await call('patch', '/v1/applications/{id}', 200, {
      ...asAdmin,
      body: { name: 'The shop' },
    });
    await call('post', '/v1/applications', 201, {
      auth: adminAuth,
      body: { name: 'Another' },
    });
    await call('get', '/v1/applications', 200, {
      auth: adminAuth,
      query: { limit: 1 }, // with a nextCursor
    });
    const first = await call(
      'post',
      '/v1/applications/{id}/rotate-key',
      200,
      asAdmin,
    );
    // And with an overlap, with the old key used once, so that the fields
    // about the old key have values.
    const rotated = await call(
      'post',
      '/v1/applications/{id}/rotate-key',
      200,
      { ...asAdmin, body: { keepOldKeyHours: 1 } },
    );
    await call('get', '/v1/endpoints', 200, { auth: appAuth(first.apiKey) });
    await waitFor(async () => {
      const { previousKeyLastUsedAt } =
        await api.prisma.application.findUniqueOrThrow({
          where: { id: shop.id },
        });
      return previousKeyLastUsedAt;
    });
    await call('get', '/v1/applications/{id}', 200, asAdmin);
    auth.Authorization = appAuth(rotated.apiKey).Authorization;

    // Endpoints of both kinds. `/broken` answers what this test says, and
    // starts by refusing for good.
    let brokenStatus = 400;
    receiver.respondWith(({ path }) => ({
      status: path === '/broken' ? brokenStatus : path === '/gone' ? 410 : 200,
      body: 'seen',
    }));
    const good = await call('post', '/v1/endpoints', 201, {
      auth,
      body: {
        url: `${receiver.url}/ok`,
        description: 'Orders',
        rateLimitPerSecond: 100,
      },
    });
    const broken = await call('post', '/v1/endpoints', 201, {
      auth,
      body: { url: `${receiver.url}/broken` },
    });
    // Nothing listens where the tests point Telegram: its deliveries get no
    // answer at all.
    const chat = await call('post', '/v1/endpoints', 201, {
      auth,
      body: {
        type: 'TELEGRAM',
        telegram: {
          botToken: '123456:not-a-real-token-for-tests',
          chatId: '-100123',
        },
        eventTypes: ['shop.closed'],
      },
    });
    const toGood = { auth, params: { id: good.id } };
    const toBroken = { auth, params: { id: broken.id } };
    const toChat = { auth, params: { id: chat.id } };
    await call('get', '/v1/endpoints', 200, { auth, query: { limit: 2 } });
    await call('get', '/v1/endpoints/{id}', 200, toChat);
    await call('get', '/v1/endpoints/{id}/secret', 200, toGood);
    await call('post', '/v1/endpoints/{id}/secret/rotate', 200, toGood);

    // An event: one delivery succeeds, the other is refused for good.
    const order = {
      eventType: 'order.paid',
      payload: { orderId: 1, lines: [null, 'a'] },
    };
    const once = { 'Idempotency-Key': 'order-1' };
    const sent = { auth, headers: once, body: order };
    const event = await call('post', '/v1/events', 202, sent);
    await call('post', '/v1/events', 200, sent);
    await call('post', '/v1/events', 422, {
      ...sent,
      body: { ...order, eventType: 'order.refunded' },
    });
    await allFinished();
    const theEvent = { auth, params: { id: event.id } };
    await call('get', '/v1/events', 200, { auth });
    await call('get', '/v1/events/{id}', 200, theEvent);
    await call('get', '/v1/events/{id}/attempts', 200, theEvent);
    await call('get', '/v1/endpoints/{id}/deliveries', 200, toBroken);

    // The receiver now fails for a while: the replay waits for its retry,
    // which is then brought forward.
    brokenStatus = 500;
    const replay = await call('post', '/v1/events/{id}/replay', 202, theEvent);
    await attempted(replay.data[0].id);
    await call('get', '/v1/endpoints/{id}/deliveries', 200, {
      ...toBroken,
      query: { limit: 1 },
    });
    brokenStatus = 200;
    await call('post', '/v1/events/{id}/endpoints/{endpointId}/retry', 202, {
      auth,
      params: { id: event.id, endpointId: broken.id },
    });
    await allFinished();
    await call('post', '/v1/events/{id}/endpoints/{endpointId}/replay', 202, {
      auth,
      params: { id: event.id, endpointId: good.id },
    });

    // A test event that gets no answer, so its attempt has no status code.
    const test = await call('post', '/v1/endpoints/{id}/test', 202, toChat);
    await attempted(test.deliveries[0].id);
    await call('get', '/v1/events/{id}/attempts', 200, {
      auth,
      params: { id: test.id },
    });
    await call('get', '/v1/events', 200, { auth, query: { limit: 1 } });
    await call('post', '/v1/endpoints/{id}/replay', 202, {
      ...toGood,
      body: { since: '2020-01-01T00:00:00Z' },
    });

    // Disabled, with a reason and a time.
    await call('patch', '/v1/endpoints/{id}', 200, {
      ...toGood,
      body: { enabled: false },
    });
    await call('post', '/v1/endpoints/{id}/test', 409, toGood);

    // The overview while things are wrong: an endpoint that says 410 Gone
    // (Hookrelay disables it, with a dead letter), a Telegram chat that is being
    // retried, and a delivery that no worker has taken yet.
    await call('post', '/v1/endpoints', 201, {
      auth,
      body: { url: `${receiver.url}/gone`, description: 'Old shop' },
    });
    const closed = await call('post', '/v1/events', 202, {
      auth,
      body: { eventType: 'shop.closed', payload: {} },
    });
    // Not until they have finished: Telegram's waits for its retry.
    await waitFor(
      async () =>
        (await api.prisma.delivery.count({
          where: { eventId: closed.id, attemptCount: 0 },
        })) === 0,
    );
    await api.prisma.delivery.create({
      data: { eventId: event.id, endpointId: broken.id },
    });
    const stats = await call('get', '/v1/stats', 200, { auth });
    // Each field that can be null has a value in one of the rows.
    expect(
      Object.keys(stats.failingEndpoints[0]).filter((field) =>
        stats.failingEndpoints.every(
          (row: Record<string, unknown>) => row[field] === null,
        ),
      ),
    ).toEqual([]);
    expect(stats.waitingSince).not.toBeNull();

    // What an error looks like: a list of messages, one message, and the
    // answers that come without `error`.
    await call('get', '/v1/events', 401);
    await call('post', '/v1/endpoints', 400, { auth, body: {} });
    await call('get', '/v1/events', 400, { auth, query: { cursor: 'x' } });
    const unknown = { auth, params: { id: 'unknown' } };
    await call('get', '/v1/endpoints/{id}', 404, unknown);
    await call('delete', '/v1/endpoints/{id}', 404, unknown);
    await call('post', '/v1/events', 413, {
      auth,
      body: { eventType: 'big', payload: { text: 'x'.repeat(300_000) } },
    });

    await call('get', '/health', 200);
    await call('get', '/health/ready', 200);
    await call('delete', '/v1/endpoints/{id}', 204, toChat);
    await call('delete', '/v1/applications/{id}', 204, asAdmin);

    // The rest needs another setup: over the rate limit, shutting down, and
    // without a database.
    const limited = await createTestApp((b) =>
      b
        .overrideProvider(ConfigService)
        .useValue(configWith({ INGEST_RATE_LIMIT_PER_SECOND: '1' }))
        // A busy machine must not turn the 429 into a request let through.
        .overrideProvider(INGEST_LIMITER_DEADLINE_MS)
        .useValue(PATIENT_LIMITER_DEADLINE_MS),
    );
    try {
      const { apiKey } = await createApplication(limited, 'Busy');
      const busy = { on: limited, auth: appAuth(apiKey), body: order };
      // The first request is slow; both of the next two must be within 1 s.
      await request('get', '/v1/events', busy).expect(200);
      const both = await Promise.all([
        request('post', '/v1/events', busy),
        request('post', '/v1/events', busy),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([202, 429]);
      for (const res of both) verify('post', '/v1/events', res);

      limited.app.get(HealthController).onModuleDestroy();
      await call('get', '/health/ready', 503, { on: limited });
    } finally {
      await limited.app.close();
    }

    const noDatabase = await createTestApp((b) =>
      b.overrideProvider(PrismaService).useValue({
        $queryRaw: () => Promise.reject(new Error('the database is down')),
      }),
    );
    try {
      await call('get', '/health/ready', 503, { on: noDatabase });
    } finally {
      await noDatabase.app.close();
    }

    // No route, and no success status of one, was left out.
    const successes = answers((status) => status < '300');
    expect(successes.filter((name) => !checked.has(name))).toEqual([]);
  });
});
