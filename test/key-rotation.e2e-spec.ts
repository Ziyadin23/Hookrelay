import { generateApiKey, hashApiKey } from '../src/auth/api-key.js';
import { recordReplacedKeyUse } from '../src/auth/replaced-key-use.js';
import {
  countBlockedQueries,
  holdTransaction,
  waitForBlockedQuery,
} from './helpers/pg-locks.js';
import {
  adminAuth,
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { waitFor } from './helpers/wait-for.js';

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

  /** Holds the application's row with `lock`, as another transaction would. */
  const holdRow = (lock = 'FOR UPDATE') =>
    holdTransaction(ctx.prisma, (tx) =>
      tx.$queryRawUnsafe(
        `SELECT id FROM applications WHERE id = $1 ${lock}`,
        id,
      ),
    );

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

  // An event being inserted locks its application's row until it commits (FOR
  // KEY SHARE, for the foreign key). A rotation that has to wait for that lock
  // gets no turn while events keep coming, and the old key works all that time.
  it('does not wait for events that are being accepted', async () => {
    const { commit, done } = await holdRow('FOR KEY SHARE');
    /** Rotates, and fails if the rotation waits for a lock instead of answering. */
    const rotateNow = async (body?: object) => {
      let answered = false;
      const rotation = rotate(body).then((rotated) => {
        answered = true;
        return rotated;
      });
      // Whichever comes first: the answer, or a query that waits for a lock.
      await waitFor(
        async () => answered || (await countBlockedQueries(ctx.prisma)) > 0,
      );
      expect(answered ? 'answered' : 'waiting for a lock').toBe('answered');
      return rotation;
    };
    try {
      // The first fills previous_api_key_hash and the second empties it again:
      // both of the hashes that a rotation changes.
      const second = await rotateNow({ keepOldKeyHours: 24 });
      const third = await rotateNow();
      expect(await statuses(first, second.apiKey, third.apiKey)).toEqual([
        401, 401, 200,
      ]);
    } finally {
      commit();
      await done;
    }
  });

  // The indexes on the two hashes are partial (see the migration) and unique.
  it('still refuses two applications with the same key hash', async () => {
    const other = await createApplication(ctx);
    const copyToOther = (data: {
      apiKeyHash?: string;
      previousApiKeyHash?: string;
    }) => ctx.prisma.application.update({ where: { id: other.id }, data });
    await rotate({ keepOldKeyHours: 1 });
    const { apiKeyHash, previousApiKeyHash } = await row();

    await expect(copyToOther({ apiKeyHash })).rejects.toMatchObject({
      code: 'P2002',
    });
    await expect(
      copyToOther({ previousApiKeyHash: previousApiKeyHash! }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  describe('when the old key was last used', () => {
    const lastUsed = async () => (await row()).previousKeyLastUsedAt;
    /** The time is written after the answer, so a test waits for it. */
    const written = () => waitFor(lastUsed);

    beforeEach(() => rotate({ keepOldKeyHours: 24 }));

    it('is null until the old key is used; the new key does not count', async () => {
      const { apiKey } = await rotate({ keepOldKeyHours: 24 });
      await statuses(apiKey);

      expect((await application()).previousKeyLastUsedAt).toBeNull();
    });

    it('is written when the old key is used, and leaves updatedAt alone', async () => {
      const { updatedAt } = await application();
      const before = Date.now();
      expect(await statuses(first)).toEqual([200]);

      const time = (await written())!;
      expect(time.getTime()).toBeGreaterThanOrEqual(before);
      expect(time.getTime()).toBeLessThanOrEqual(Date.now());
      const after = await application();
      expect(after.previousKeyLastUsedAt).toBe(time.toISOString());
      expect(after.updatedAt).toBe(updatedAt);
    });

    it('is written again once it is more than a minute old', async () => {
      const twoMinutesAgo = new Date(Date.now() - 120_000);
      await ctx.prisma.application.update({
        where: { id },
        data: { previousKeyLastUsedAt: twoMinutesAgo },
      });
      await statuses(first);

      await waitFor(async () => (await lastUsed())! > twoMinutesAgo);
    });

    it('starts again at null with the next rotation', async () => {
      await statuses(first);
      await written();
      await rotate({ keepOldKeyHours: 24 });

      expect((await application()).previousKeyLastUsedAt).toBeNull();
    });

    it('is not shown once the overlap is over', async () => {
      await statuses(first);
      await written();
      await ctx.prisma.application.update({
        where: { id },
        data: { previousKeyExpiresAt: new Date(Date.now() - 1000) },
      });

      expect((await application()).previousKeyLastUsedAt).toBeNull();
    });

    it('never makes a request wait, even while the row is locked', async () => {
      const { commit, done } = await holdRow();
      // More requests than the API has database connections (10): writes that
      // queued for the row would take all of them.
      const many = Array<string>(20).fill(first);
      expect(await statuses(...many)).toEqual(many.map(() => 200));
      commit();
      await done;

      await statuses(first);
      await written();
    });

    it('does not keep a process from shutting down while the row is locked', async () => {
      const other = await createTestApp();
      const { commit, done } = await holdRow();
      await other.http().get('/v1/endpoints').set(appAuth(first)).expect(200);
      await other.app.close();
      commit();
      await done;
    });

    describe('the write itself', () => {
      /** As a request that read `lastUsedAt` null would write it, at `at`. */
      const use = (at = new Date()) =>
        recordReplacedKeyUse(ctx.prisma, id, hashApiKey(first), null, at);

      it('writes at most once a minute, whatever the caller has read', async () => {
        const start = Date.now();

        expect(await use(new Date(start))).toBe(1);
        expect(await use(new Date(start + 59_000))).toBe(0);
        expect(await use(new Date(start + 61_000))).toBe(1);
      });

      it('writes once for many calls at the same moment', async () => {
        const rows = await Promise.all(Array.from({ length: 20 }, () => use()));

        expect(rows.filter((count) => count === 1)).toHaveLength(1);
      });

      // What a rotation or a rename holds on the row.
      it.each(['FOR UPDATE', 'FOR NO KEY UPDATE'])(
        'passes over a row held %s, without waiting',
        async (lock) => {
          const { commit, done } = await holdRow(lock);

          expect(await use()).toBe(0);
          commit();
          await done;
        },
      );

      // The lock that every accepted event holds on its application's row: a
      // sender that is busy with the old key must still be noticed.
      it('is not held off by events being accepted', async () => {
        const { commit, done } = await holdRow('FOR KEY SHARE');

        expect(await use()).toBe(1);
        commit();
        await done;
      });

      it('does nothing for a key that is no longer the replaced one', async () => {
        await rotate({ keepOldKeyHours: 24 });

        expect(await use()).toBe(0);
        expect(await lastUsed()).toBeNull();
      });
    });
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
