import { hashApiKey } from '../src/auth/api-key.js';
import {
  adminAuth,
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';

describe('Applications (admin)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  beforeEach(() => resetDatabase(ctx.prisma));
  afterAll(() => ctx.app.close());

  describe('auth', () => {
    it.each([
      ['no header', {}],
      ['wrong admin key', { Authorization: 'Bearer wrong-key' }],
      ['non-bearer scheme', { Authorization: 'Basic abc' }],
    ])('rejects %s with 401', async (_label, headers) => {
      await ctx.http().get('/v1/applications').set(headers).expect(401);
    });

    it("rejects an application's own API key: apps can't manage tenants", async () => {
      const { apiKey } = await createApplication(ctx);
      await ctx.http().get('/v1/applications').set(appAuth(apiKey)).expect(401);
    });
  });

  describe('POST /v1/applications', () => {
    it('returns the plaintext key once and stores only its hash', async () => {
      const res = await ctx
        .http()
        .post('/v1/applications')
        .set(adminAuth)
        .send({ name: 'Acme' })
        .expect(201);

      expect(res.body).toMatchObject({ name: 'Acme' });
      expect(res.body.apiKey).toMatch(/^hr_/);
      expect(res.body.apiKey.startsWith(res.body.apiKeyPrefix)).toBe(true);
      expect(res.body).not.toHaveProperty('apiKeyHash');

      const row = await ctx.prisma.application.findUniqueOrThrow({
        where: { id: res.body.id },
      });
      expect(row.apiKeyHash).toBe(hashApiKey(res.body.apiKey));
      expect(JSON.stringify(row)).not.toContain(res.body.apiKey);
    });

    it.each([
      ['missing name', {}],
      ['empty name', { name: '' }],
      ['name too long', { name: 'x'.repeat(101) }],
      ['unknown field', { name: 'ok', admin: true }],
    ])('rejects %s with 400', async (_label, body) => {
      await ctx
        .http()
        .post('/v1/applications')
        .set(adminAuth)
        .send(body)
        .expect(400);
    });
  });

  describe('GET /v1/applications/:id', () => {
    it('never exposes the key or its hash', async () => {
      const { id } = await createApplication(ctx);
      const res = await ctx
        .http()
        .get(`/v1/applications/${id}`)
        .set(adminAuth)
        .expect(200);
      expect(res.body).not.toHaveProperty('apiKey');
      expect(res.body).not.toHaveProperty('apiKeyHash');
    });

    it('returns 404 for an unknown id', async () => {
      await ctx
        .http()
        .get('/v1/applications/does-not-exist')
        .set(adminAuth)
        .expect(404);
    });
  });

  describe('PATCH /v1/applications/:id', () => {
    it('renames', async () => {
      const { id } = await createApplication(ctx, 'Old');
      const res = await ctx
        .http()
        .patch(`/v1/applications/${id}`)
        .set(adminAuth)
        .send({ name: 'New' })
        .expect(200);
      expect(res.body.name).toBe('New');
    });

    it('rejects null', async () => {
      const { id } = await createApplication(ctx);
      await ctx
        .http()
        .patch(`/v1/applications/${id}`)
        .set(adminAuth)
        .send({ name: null })
        .expect(400);
    });
  });

  describe('POST /v1/applications/:id/rotate-key', () => {
    it('issues a new key and the old one stops working', async () => {
      const { id, apiKey: oldKey } = await createApplication(ctx);
      await ctx.http().get('/v1/endpoints').set(appAuth(oldKey)).expect(200);

      const res = await ctx
        .http()
        .post(`/v1/applications/${id}/rotate-key`)
        .set(adminAuth)
        .expect(200);
      const newKey: string = res.body.apiKey;
      expect(newKey).not.toBe(oldKey);

      await ctx.http().get('/v1/endpoints').set(appAuth(oldKey)).expect(401);
      await ctx.http().get('/v1/endpoints').set(appAuth(newKey)).expect(200);
    });
  });

  describe('DELETE /v1/applications/:id', () => {
    it('deletes the application and its endpoints', async () => {
      const { id, apiKey } = await createApplication(ctx);
      await ctx
        .http()
        .post('/v1/endpoints')
        .set(appAuth(apiKey))
        .send({ url: 'https://example.com/hook' })
        .expect(201);

      await ctx
        .http()
        .delete(`/v1/applications/${id}`)
        .set(adminAuth)
        .expect(204);

      await ctx.http().get(`/v1/applications/${id}`).set(adminAuth).expect(404);
      expect(await ctx.prisma.endpoint.count()).toBe(0);
      await ctx.http().get('/v1/endpoints').set(appAuth(apiKey)).expect(401);
    });

    it('returns 404 for an unknown id', async () => {
      await ctx
        .http()
        .delete('/v1/applications/nope')
        .set(adminAuth)
        .expect(404);
    });
  });

  describe('GET /v1/applications (pagination)', () => {
    it('walks every page exactly once, newest first', async () => {
      for (let i = 0; i < 5; i++) await createApplication(ctx, `app-${i}`);

      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res: {
          body: { data: { name: string }[]; nextCursor: string | null };
        } = await ctx
          .http()
          .get('/v1/applications')
          .query({ limit: 2, ...(cursor ? { cursor } : {}) })
          .set(adminAuth)
          .expect(200);
        seen.push(...res.body.data.map((a) => a.name));
        cursor = res.body.nextCursor;
        pages++;
      } while (cursor);

      expect(pages).toBe(3);
      expect(seen).toEqual(['app-4', 'app-3', 'app-2', 'app-1', 'app-0']);
    });

    it.each([['0'], ['101'], ['abc']])('rejects limit=%s', async (limit) => {
      await ctx
        .http()
        .get('/v1/applications')
        .query({ limit })
        .set(adminAuth)
        .expect(400);
    });
  });
});
