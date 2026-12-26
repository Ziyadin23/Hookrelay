import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SecretCipher } from '../src/crypto/secret-cipher.js';
import { EndpointsService } from '../src/endpoints/endpoints.service.js';
import {
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { UNSENDABLE_URLS } from './helpers/unsendable-urls.js';
import { configWith } from './helpers/config-override.js';
import { TEST_ENV } from './test-env.js';

describe('Endpoints', () => {
  let ctx: TestContext;
  let auth: { Authorization: string };

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    auth = appAuth((await createApplication(ctx)).apiKey);
  });
  afterAll(() => ctx.app.close());

  const createEndpoint = async (
    body: Record<string, unknown> = {},
    headers = auth,
  ) =>
    (
      await ctx
        .http()
        .post('/v1/endpoints')
        .set(headers)
        .send({ url: 'https://example.com/hook', ...body })
        .expect(201)
    ).body;

  describe('auth', () => {
    it('rejects requests without a key', async () => {
      await ctx.http().get('/v1/endpoints').expect(401);
    });

    it('rejects an unknown key', async () => {
      await ctx
        .http()
        .get('/v1/endpoints')
        .set(appAuth('hr_not-a-real-key'))
        .expect(401);
    });

    it('rejects the admin key: it manages tenants, not their endpoints', async () => {
      await ctx
        .http()
        .get('/v1/endpoints')
        .set({ Authorization: `Bearer ${process.env.ADMIN_API_KEY}` })
        .expect(401);
    });
  });

  describe('POST /v1/endpoints', () => {
    it('creates an endpoint with a whsec_ signing secret', async () => {
      const ep = await createEndpoint({
        description: 'Orders',
        eventTypes: ['order.paid', 'order.refunded'],
        rateLimitPerSecond: 10,
      });
      expect(ep).toMatchObject({
        url: 'https://example.com/hook',
        description: 'Orders',
        eventTypes: ['order.paid', 'order.refunded'],
        rateLimitPerSecond: 10,
        enabled: true,
        consecutiveFailures: 0,
      });
      expect(ep.secret).toMatch(/^whsec_[A-Za-z0-9+/]{32}$/);
    });

    it('defaults to all event types and no rate limit', async () => {
      const ep = await createEndpoint();
      expect(ep.eventTypes).toEqual([]);
      expect(ep.rateLimitPerSecond).toBeNull();
    });

    it('removes duplicate event types', async () => {
      const ep = await createEndpoint({ eventTypes: ['a.b', 'a.b', 'c.d'] });
      expect(ep.eventTypes).toEqual(['a.b', 'c.d']);
    });

    it('accepts localhost URLs (needed for local receivers)', async () => {
      await createEndpoint({ url: 'http://localhost:4000/hook' });
    });

    it.each([
      ['missing url', { url: undefined }],
      ['not a URL', { url: 'not a url' }],
      ['ftp scheme', { url: 'ftp://example.com/x' }],
      ['no scheme', { url: 'example.com/hook' }],
      ['username in url', { url: 'https://user@example.com/hook' }],
      [
        'username and password in url',
        { url: 'https://user:pass@example.com/hook' },
      ],
      ['bad event type', { eventTypes: ['has space'] }],
      ['eventTypes not an array', { eventTypes: 'order.paid' }],
      ['rate limit 0', { rateLimitPerSecond: 0 }],
      ['fractional rate limit', { rateLimitPerSecond: 1.5 }],
      ['unknown field', { secret: 'whsec_mine' }],
    ])('rejects %s with 400', async (_label, body) => {
      await ctx
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: 'https://example.com/hook', ...body })
        .expect(400);
    });
  });

  describe('reading', () => {
    it('GET /:id omits the secret; GET /:id/secret returns it', async () => {
      const ep = await createEndpoint();
      const got = await ctx
        .http()
        .get(`/v1/endpoints/${ep.id}`)
        .set(auth)
        .expect(200);
      expect(got.body).not.toHaveProperty('secret');

      const secret = await ctx
        .http()
        .get(`/v1/endpoints/${ep.id}/secret`)
        .set(auth)
        .expect(200);
      expect(secret.body).toEqual({ secret: ep.secret });
    });

    it('list omits secrets and paginates', async () => {
      for (let i = 0; i < 3; i++)
        await createEndpoint({ description: `ep-${i}` });

      const first = await ctx
        .http()
        .get('/v1/endpoints')
        .query({ limit: 2 })
        .set(auth)
        .expect(200);
      expect(
        first.body.data.map((e: { description: string }) => e.description),
      ).toEqual(['ep-2', 'ep-1']);
      expect(first.body.data[0]).not.toHaveProperty('secret');

      const second = await ctx
        .http()
        .get('/v1/endpoints')
        .query({ limit: 2, cursor: first.body.nextCursor })
        .set(auth)
        .expect(200);
      expect(
        second.body.data.map((e: { description: string }) => e.description),
      ).toEqual(['ep-0']);
      expect(second.body.nextCursor).toBeNull();
    });
  });

  describe('tenant isolation', () => {
    let otherAuth: { Authorization: string };
    let theirs: { id: string };

    beforeEach(async () => {
      otherAuth = appAuth((await createApplication(ctx, 'Other')).apiKey);
      theirs = await createEndpoint({ description: 'theirs' }, otherAuth);
      await createEndpoint({ description: 'mine' });
    });

    it("lists only the caller's endpoints", async () => {
      const res = await ctx.http().get('/v1/endpoints').set(auth).expect(200);
      expect(
        res.body.data.map((e: { description: string }) => e.description),
      ).toEqual(['mine']);
    });

    it.each([
      ['GET', (id: string) => `/v1/endpoints/${id}`],
      ['GET', (id: string) => `/v1/endpoints/${id}/secret`],
      ['PATCH', (id: string) => `/v1/endpoints/${id}`],
      ['DELETE', (id: string) => `/v1/endpoints/${id}`],
    ])(
      "%s %s on another tenant's endpoint returns 404, not 403",
      async (method, path) => {
        const req = ctx
          .http()
          [method.toLowerCase() as 'get' | 'patch' | 'delete'](path(theirs.id));
        await req.set(auth).send({ description: 'hijacked' }).expect(404);
      },
    );

    it("POST /:id/secret/rotate on another tenant's endpoint returns 404", async () => {
      await ctx
        .http()
        .post(`/v1/endpoints/${theirs.id}/secret/rotate`)
        .set(auth)
        .expect(404);
    });

    it("leaves the other tenant's endpoint untouched", async () => {
      const before = await ctx.prisma.endpoint.findUniqueOrThrow({
        where: { id: theirs.id },
      });
      await ctx
        .http()
        .patch(`/v1/endpoints/${theirs.id}`)
        .set(auth)
        .send({ enabled: false });
      await ctx
        .http()
        .post(`/v1/endpoints/${theirs.id}/secret/rotate`)
        .set(auth);
      await ctx.http().delete(`/v1/endpoints/${theirs.id}`).set(auth);
      const row = await ctx.prisma.endpoint.findUniqueOrThrow({
        where: { id: theirs.id },
      });
      expect(row).toEqual(before);
    });

    // The read-then-write checks above would still pass if a refactor dropped the
    // read, so skip the read here and prove each write refuses on its own.
    describe('the writes themselves are scoped by applicationId', () => {
      let service: EndpointsService;
      let myApplicationId: string;

      beforeEach(async () => {
        service = ctx.app.get(EndpointsService);
        myApplicationId = (
          await ctx.prisma.endpoint.findFirstOrThrow({
            where: { description: 'mine' },
          })
        ).applicationId;
        // Pretend the ownership read passed (as if it had been removed).
        service.get = async () => ({ type: 'HTTP', enabled: true }) as never;
      });
      afterEach(() => {
        // The stubs are own properties; deleting them uncovers the real methods.
        delete (service as Partial<EndpointsService>).get;
      });

      const expectUnchanged = async () =>
        expect(
          await ctx.prisma.endpoint.findUniqueOrThrow({
            where: { id: theirs.id },
          }),
        ).toMatchObject({
          description: 'theirs',
          enabled: true,
          previousSecret: null,
        });

      it('update', async () => {
        await expect(
          service.update(myApplicationId, theirs.id, { enabled: false }),
        ).rejects.toMatchObject({ code: 'P2025' });
        await expectUnchanged();
      });

      it('rotateSecret', async () => {
        await expect(
          service.rotateSecret(myApplicationId, theirs.id),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expectUnchanged();
      });

      it('remove', async () => {
        await expect(
          service.remove(myApplicationId, theirs.id),
        ).rejects.toMatchObject({ code: 'P2025' });
        await expectUnchanged();
      });
    });
  });

  describe('POST /v1/endpoints/:id/secret/rotate', () => {
    const rotate = (id: string) =>
      ctx.http().post(`/v1/endpoints/${id}/secret/rotate`).set(auth);

    /** The current and the previous secret, as stored, decrypted. */
    const storedSecrets = async (id: string) => {
      const row = await ctx.prisma.endpoint.findUniqueOrThrow({
        where: { id },
        select: { applicationId: true, secret: true, previousSecret: true },
      });
      const cipher = new SecretCipher(TEST_ENV.SECRETS_ENCRYPTION_KEY);
      const open = (stored: string) =>
        cipher.decrypt(stored, row.applicationId);
      return [open(row.secret), row.previousSecret && open(row.previousSecret)];
    };

    it('answers the new secret and keeps the old one signing for 24 hours', async () => {
      const ep = await createEndpoint();

      const res = await rotate(ep.id).expect(200);

      expect(res.body.secret).toMatch(/^whsec_[A-Za-z0-9+/]{32}$/);
      expect(res.body.secret).not.toBe(ep.secret);
      const validUntil = new Date(res.body.previousSecretValidUntil).getTime();
      expect(validUntil - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
      expect(await storedSecrets(ep.id)).toEqual([res.body.secret, ep.secret]);
    });

    // Both calls used to read the same current secret and then write over each
    // other, so the one that wrote first got a secret that was never stored.
    it('keeps every secret it hands out usable when two rotations run at once', async () => {
      const ep = await createEndpoint();

      for (let round = 0; round < 10; round++) {
        const [a, b] = await Promise.all([rotate(ep.id), rotate(ep.id)]);

        expect([a.status, b.status]).toEqual([200, 200]);
        const returned = [a.body.secret, b.body.secret];
        expect(new Set(returned).size).toBe(2);
        // The rotations are serial: the later one is current, the earlier one
        // is what it replaced. Nothing is handed out that is not stored.
        const stored = await storedSecrets(ep.id);
        expect([...returned].sort()).toEqual([...stored].sort());
      }
    });

    // A rotation inside the overlap of an earlier one ends that earlier overlap:
    // only one old secret is kept. This is on purpose (a leaked secret has to be
    // killable at once), and docs/api.md says so.
    it('lets a second rotation end the first overlap, keeping only the latest old secret', async () => {
      const ep = await createEndpoint();
      const first = await rotate(ep.id).expect(200);

      const second = await rotate(ep.id).expect(200);

      expect(await storedSecrets(ep.id)).toEqual([
        second.body.secret,
        first.body.secret,
      ]);
      expect(await storedSecrets(ep.id)).not.toContain(ep.secret);
      const validUntil = new Date(second.body.previousSecretValidUntil);
      expect(validUntil.getTime() - Date.now()).toBeGreaterThan(
        23 * 60 * 60 * 1000,
      );
    });
  });

  // ALLOW_PRIVATE_URLS=true here (the test default). The strict policy has its
  // own copy of these in ssrf.e2e-spec.ts.
  describe('URLs that cannot be sent to', () => {
    it.each(UNSENDABLE_URLS)(
      'POST refuses %s with 400',
      async (url, message) => {
        const res = await ctx
          .http()
          .post('/v1/endpoints')
          .set(auth)
          .send({ url })
          .expect(400);
        expect(res.body.message).toMatch(message);
      },
    );

    it.each(UNSENDABLE_URLS)(
      'PATCH refuses %s with 400',
      async (url, message) => {
        const ep = await createEndpoint();
        const res = await ctx
          .http()
          .patch(`/v1/endpoints/${ep.id}`)
          .set(auth)
          .send({ url })
          .expect(400);
        expect(res.body.message).toMatch(message);
      },
    );
  });

  describe('PATCH /v1/endpoints/:id', () => {
    it('updates fields and clears nullable ones with null', async () => {
      const ep = await createEndpoint({
        description: 'd',
        rateLimitPerSecond: 5,
      });
      const res = await ctx
        .http()
        .patch(`/v1/endpoints/${ep.id}`)
        .set(auth)
        .send({
          url: 'https://example.org/new',
          eventTypes: ['user.created'],
          description: null,
          rateLimitPerSecond: null,
        })
        .expect(200);
      expect(res.body).toMatchObject({
        url: 'https://example.org/new',
        eventTypes: ['user.created'],
        description: null,
        rateLimitPerSecond: null,
      });
    });

    it('leaves omitted fields alone', async () => {
      const ep = await createEndpoint({
        description: 'keep',
        eventTypes: ['a.b'],
      });
      const res = await ctx
        .http()
        .patch(`/v1/endpoints/${ep.id}`)
        .set(auth)
        .send({ url: 'https://example.org/x' })
        .expect(200);
      expect(res.body).toMatchObject({
        description: 'keep',
        eventTypes: ['a.b'],
      });
    });

    it.each([
      ['null url', { url: null }],
      ['username in url', { url: 'https://user@example.com/hook' }],
      [
        'username and password in url',
        { url: 'https://user:pass@example.com/hook' },
      ],
      ['null eventTypes', { eventTypes: null }],
      ['null enabled', { enabled: null }],
      ['string enabled', { enabled: 'yes' }],
    ])('rejects %s with 400', async (_label, body) => {
      const ep = await createEndpoint();
      await ctx
        .http()
        .patch(`/v1/endpoints/${ep.id}`)
        .set(auth)
        .send(body)
        .expect(400);
    });

    it('disabling manually records a reason', async () => {
      const ep = await createEndpoint();
      const res = await ctx
        .http()
        .patch(`/v1/endpoints/${ep.id}`)
        .set(auth)
        .send({ enabled: false })
        .expect(200);
      expect(res.body).toMatchObject({
        enabled: false,
        disabledReason: 'Disabled manually',
      });
      expect(res.body.disabledAt).not.toBeNull();
    });

    it('re-enabling clears the reason and resets the failure counter', async () => {
      const ep = await createEndpoint();
      // Simulate what auto-disable (Phase 3) will do.
      await ctx.prisma.endpoint.update({
        where: { id: ep.id },
        data: {
          enabled: false,
          disabledReason: 'Auto-disabled after 5 consecutive failed deliveries',
          disabledAt: new Date(),
          consecutiveFailures: 5,
        },
      });

      const res = await ctx
        .http()
        .patch(`/v1/endpoints/${ep.id}`)
        .set(auth)
        .send({ enabled: true })
        .expect(200);
      expect(res.body).toMatchObject({
        enabled: true,
        disabledReason: null,
        disabledAt: null,
        consecutiveFailures: 0,
      });
    });
  });

  describe('DELETE /v1/endpoints/:id', () => {
    it('deletes, then 404s', async () => {
      const ep = await createEndpoint();
      await ctx.http().delete(`/v1/endpoints/${ep.id}`).set(auth).expect(204);
      await ctx.http().get(`/v1/endpoints/${ep.id}`).set(auth).expect(404);
    });
  });

  // An application may have at most MAX_ENDPOINTS_PER_APPLICATION endpoints,
  // because every event is fanned out to all of them in one transaction.
  describe('the limit on endpoints per application', () => {
    const CAP = 3;
    let capped: TestContext;
    let capAuth: { Authorization: string };
    let applicationId: string;

    beforeAll(async () => {
      capped = await createTestApp((b) =>
        b
          .overrideProvider(ConfigService)
          .useValue(configWith({ MAX_ENDPOINTS_PER_APPLICATION: String(CAP) })),
      );
    });
    beforeEach(async () => {
      await resetDatabase(capped.prisma);
      const app = await createApplication(capped);
      applicationId = app.id;
      capAuth = appAuth(app.apiKey);
    });
    afterAll(() => capped.app.close());

    const create = (headers = capAuth) =>
      capped
        .http()
        .post('/v1/endpoints')
        .set(headers)
        .send({ url: 'https://example.com/hook' });

    const count = (id = applicationId) =>
      capped.prisma.endpoint.count({ where: { applicationId: id } });

    /** Endpoints written straight to the database, past what the API allows. */
    const insertDirectly = (n: number) =>
      capped.prisma.endpoint.createMany({
        data: Array.from({ length: n }, () => ({
          applicationId,
          url: 'https://example.com/hook',
          secret: 'whsec_x',
        })),
      });

    it('answers 409 and says why when the application is at the limit', async () => {
      for (let i = 0; i < CAP; i++) await create().expect(201);

      const res = await create().expect(409);

      expect(res.body.message).toContain(`at most ${CAP} endpoints`);
      expect(await count()).toBe(CAP);
    });

    it("counts only the application's own endpoints, and a delete makes room", async () => {
      const first = (await create().expect(201)).body.id;
      await create().expect(201);
      await create().expect(201);
      const other = appAuth((await createApplication(capped, 'Other')).apiKey);
      await create(other).expect(201);

      await create().expect(409);
      await capped.http().delete(`/v1/endpoints/${first}`).set(capAuth);
      await create().expect(201);
    });

    // Two creates that both count CAP-1 endpoints must not both insert.
    it('lets exactly one of several concurrent creates take the last place', async () => {
      await insertDirectly(CAP - 1);

      const results = await Promise.all(
        Array.from({ length: 6 }, () => create().then((res) => res.status)),
      );

      expect(results.filter((status) => status === 201)).toHaveLength(1);
      expect(results.filter((status) => status === 409)).toHaveLength(5);
      expect(await count()).toBe(CAP);
    });

    it('keeps an application that is already over the limit working, and refuses only new endpoints', async () => {
      await insertDirectly(CAP + 2);

      await create().expect(409);
      const listed = await capped.http().get('/v1/endpoints').set(capAuth);
      expect(listed.body.data).toHaveLength(CAP + 2);
      // Events still go to all of them.
      await capped
        .http()
        .post('/v1/events')
        .set(capAuth)
        .send({ eventType: 'a.b', payload: {} })
        .expect(202);
      expect(await capped.prisma.delivery.count()).toBe(CAP + 2);
      // Deleting down to 2 (under the limit of 3) makes room for one more.
      const ids = (
        await capped.prisma.endpoint.findMany({ select: { id: true } })
      ).map((e) => e.id);
      for (const id of ids.slice(0, 3)) {
        await capped.http().delete(`/v1/endpoints/${id}`).set(capAuth);
      }
      await create().expect(201);
      await create().expect(409);
    });
  });
});
