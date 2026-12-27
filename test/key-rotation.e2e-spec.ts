import { generateApiKey, hashApiKey } from '../src/auth/api-key.js';
import { holdTransaction, waitForBlockedQuery } from './helpers/pg-locks.js';
import {
  adminAuth,
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';

const HOUR_MS = 60 * 60 * 1000;

interface Rotated {
  apiKey: string;
  previousKeyExpiresAt: string | null;
}

describe('Rotating an API key', () => {
  let ctx: TestContext;
  /** The application of each test, and the key it started with. */
  let id: string;
  let first: string;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    ({ id, apiKey: first } = await createApplication(ctx));
  });
  afterAll(() => ctx.app.close());

  const rotateRequest = () =>
    ctx.http().post(`/v1/applications/${id}/rotate-key`).set(adminAuth);

  const rotate = async (body?: object): Promise<Rotated> => {
    const request = rotateRequest();
    const res = await (body ? request.send(body) : request).expect(200);
    return res.body;
  };

  /** The status that a request with each of these keys gets, in order. */
  const statuses = (...keys: string[]) =>
    Promise.all(
      keys.map(async (key) => {
        const res = await ctx.http().get('/v1/endpoints').set(appAuth(key));
        return res.status;
      }),
    );

  const application = async () =>
    (await ctx.http().get(`/v1/applications/${id}`).set(adminAuth).expect(200))
      .body;

  const row = () => ctx.prisma.application.findUniqueOrThrow({ where: { id } });

  it.each([
    ['without a body', undefined],
    ['with an empty object', {}],
    ['with 0 hours', { keepOldKeyHours: 0 }],
  ])('%s, stops the old key at once', async (_label, body) => {
    const { apiKey, previousKeyExpiresAt } = await rotate(body);

    expect(previousKeyExpiresAt).toBeNull();
    expect(await statuses(first, apiKey)).toEqual([401, 200]);
  });

  it('with an overlap, lets both keys work and says until when', async () => {
    const before = Date.now();
    const { apiKey, previousKeyExpiresAt } = await rotate({
      keepOldKeyHours: 24,
    });

    const until = Date.parse(previousKeyExpiresAt!);
    expect(until).toBeGreaterThanOrEqual(before + 24 * HOUR_MS);
    expect(until).toBeLessThanOrEqual(Date.now() + 24 * HOUR_MS);
    expect(await statuses(first, apiKey)).toEqual([200, 200]);
    expect((await application()).previousKeyExpiresAt).toBe(
      previousKeyExpiresAt,
    );
    const list = await ctx
      .http()
      .get('/v1/applications')
      .set(adminAuth)
      .expect(200);
    expect(list.body.data[0].previousKeyExpiresAt).toBe(previousKeyExpiresAt);
  });

  it('lets the old key in as the same application', async () => {
    const { apiKey } = await rotate({ keepOldKeyHours: 1 });
    const endpoint = await ctx
      .http()
      .post('/v1/endpoints')
      .set(appAuth(apiKey))
      .send({ url: 'https://example.com/hook' })
      .expect(201);

    const seen = await ctx
      .http()
      .get(`/v1/endpoints/${endpoint.body.id}`)
      .set(appAuth(first))
      .expect(200);
    expect(seen.body.id).toBe(endpoint.body.id);
  });

  it.each([1, 168])('takes %s hours', async (keepOldKeyHours) => {
    await rotate({ keepOldKeyHours });

    expect(await statuses(first)).toEqual([200]);
  });

  it.each([
    ['more than a week', { keepOldKeyHours: 169 }],
    ['a negative number', { keepOldKeyHours: -1 }],
    ['half an hour', { keepOldKeyHours: 0.5 }],
    ['text', { keepOldKeyHours: '24' }],
    ['null', { keepOldKeyHours: null }],
    ['a misspelled field', { keepOldKeyHour: 24 }],
  ])('refuses %s with 400 and changes nothing', async (_label, body) => {
    await rotateRequest().send(body).expect(400);

    expect(await statuses(first)).toEqual([200]);
  });

  // Silently ignoring it would do the opposite of what was asked for: the old
  // key would stop at once.
  it('refuses a body that is not sent as JSON, and changes nothing', async () => {
    await rotateRequest()
      .set('content-type', 'text/plain')
      .send('{"keepOldKeyHours":24}')
      .expect(415);

    expect(await statuses(first)).toEqual([200]);
  });

  it('refuses what `curl -d` sends without a content type, too', async () => {
    await rotateRequest()
      .type('form')
      .send('{"keepOldKeyHours":24}')
      .expect(400);

    expect(await statuses(first)).toEqual([200]);
  });

  it('answers 404 for an application that does not exist', async () => {
    await ctx
      .http()
      .post('/v1/applications/nope/rotate-key')
      .set(adminAuth)
      .send({ keepOldKeyHours: 24 })
      .expect(404);
  });

  it('gives the old key the same 401 as a wrong key once the time is over', async () => {
    const { apiKey } = await rotate({ keepOldKeyHours: 24 });
    await ctx.prisma.application.update({
      where: { id },
      data: { previousKeyExpiresAt: new Date(Date.now() - 1000) },
    });

    const expired = await ctx.http().get('/v1/endpoints').set(appAuth(first));
    const wrong = await ctx
      .http()
      .get('/v1/endpoints')
      .set(appAuth(generateApiKey().key));
    expect(expired.status).toBe(401);
    expect(expired.body).toEqual(wrong.body);
    expect(await statuses(apiKey)).toEqual([200]);
    // Nothing suggests that the old key still works.
    expect((await application()).previousKeyExpiresAt).toBeNull();
    const list = await ctx
      .http()
      .get('/v1/applications')
      .set(adminAuth)
      .expect(200);
    expect(list.body.data[0].previousKeyExpiresAt).toBeNull();
  });

  it('keeps one old key: rotating again ends the earlier overlap', async () => {
    const second = (await rotate({ keepOldKeyHours: 24 })).apiKey;
    const third = (await rotate({ keepOldKeyHours: 24 })).apiKey;

    expect(await statuses(first, second, third)).toEqual([401, 200, 200]);
  });

  // What you do after a leak.
  it('stops every older key with one rotation without a body', async () => {
    const second = (await rotate({ keepOldKeyHours: 24 })).apiKey;
    const { apiKey: third, previousKeyExpiresAt } = await rotate();

    expect(previousKeyExpiresAt).toBeNull();
    expect(await statuses(first, second, third)).toEqual([401, 401, 200]);
    expect((await row()).previousApiKeyHash).toBeNull();
  });

  describe('twice at the same moment', () => {
    /**
     * Sends both rotations while the application's row is held, so that both
     * are waiting for it before either of them can run.
     */
    const together = async (...bodies: (object | undefined)[]) => {
      const { commit, done } = await holdTransaction(
        ctx.prisma,
        (tx) =>
          tx.$queryRaw`SELECT id FROM applications WHERE id = ${id} FOR UPDATE`,
      );
      const both = Promise.all(bodies.map(rotate));
      await waitForBlockedQuery(ctx.prisma, bodies.length);
      commit();
      await done;
      return both;
    };

    it('keeps the key of the later one and, as the old key, that of the earlier one', async () => {
      const [a, b] = await together(
        { keepOldKeyHours: 24 },
        { keepOldKeyHours: 24 },
      );

      const { apiKeyHash, previousApiKeyHash } = await row();
      const [later, earlier] =
        apiKeyHash === hashApiKey(a.apiKey) ? [a, b] : [b, a];
      expect(apiKeyHash).toBe(hashApiKey(later.apiKey));
      expect(previousApiKeyHash).toBe(hashApiKey(earlier.apiKey));
      expect(await statuses(first, earlier.apiKey, later.apiKey)).toEqual([
        401, 200, 200,
      ]);
    });

    it('stops the first key in either order when one of them has no body', async () => {
      await together({ keepOldKeyHours: 24 }, undefined);

      expect(await statuses(first)).toEqual([401]);
    });
  });
});
