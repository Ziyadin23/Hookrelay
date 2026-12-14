import type { Test } from 'supertest';
import {
  adminAuth,
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';

/** Whoever is reading a list: an application and its key. */
interface Tenant {
  id: string;
  auth: { Authorization: string };
}

interface Row {
  id: string;
  createdAt: Date;
}

interface Page {
  data: { id: string }[];
  nextCursor: string | null;
}

/** One list endpoint, as these tests fill it, read it and delete from it. */
interface ListUnderTest {
  name: string;
  /** false for applications: a single global list, read with the admin key. */
  tenantScoped: boolean;
  seed(owner: Tenant, rows: Row[]): Promise<void>;
  get(owner: Tenant, query: Record<string, string | number>): Test;
  /** Deletes a row the way it happens in real life. */
  remove(owner: Tenant, id: string): Promise<void>;
}

/** A fixed instant plus `seconds`, with a millisecond part so precision is exercised. */
const at = (seconds: number, ms = 123) =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, seconds, ms));

const idsOf = (page: Page) => page.data.map((row) => row.id);

const cursorOf = (page: Page): string => {
  if (page.nextCursor === null) throw new Error('expected a next page');
  return page.nextCursor;
};

/**
 * Every list endpoint paginates the same way (`pageArgs` + `toPage`), so each
 * behaviour is checked against all of them. Rows are inserted with explicit ids
 * and createdAt values (the API can't set them) and read back through HTTP.
 */
describe('List pagination', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx.app.close());

  const createTenant = async (name: string): Promise<Tenant> => {
    const { id, apiKey } = await createApplication(ctx, name);
    return { id, auth: appAuth(apiKey) };
  };

  // `ctx` is only read when a method runs, long after beforeAll has set it.
  const lists: ListUnderTest[] = [
    {
      name: 'GET /v1/events',
      tenantScoped: true,
      async seed(owner, rows) {
        await ctx.prisma.event.createMany({
          data: rows.map((row) => ({
            ...row,
            applicationId: owner.id,
            eventType: 'order.paid',
            payload: {},
          })),
        });
      },
      get: (owner, query) =>
        ctx.http().get('/v1/events').query(query).set(owner.auth),
      async remove(_owner, id) {
        // What the retention purge does.
        await ctx.prisma.event.delete({ where: { id } });
      },
    },
    {
      name: 'GET /v1/endpoints',
      tenantScoped: true,
      async seed(owner, rows) {
        await ctx.prisma.endpoint.createMany({
          data: rows.map((row) => ({
            ...row,
            applicationId: owner.id,
            url: 'https://example.com/hook',
            secret: 'whsec_test',
          })),
        });
      },
      get: (owner, query) =>
        ctx.http().get('/v1/endpoints').query(query).set(owner.auth),
      async remove(owner, id) {
        await ctx
          .http()
          .delete(`/v1/endpoints/${id}`)
          .set(owner.auth)
          .expect(204);
      },
    },
    {
      name: 'GET /v1/endpoints/:id/deliveries',
      tenantScoped: true,
      async seed(owner, rows) {
        // One endpoint and one event per tenant; every delivery points at both.
        const endpointId = `ep-${owner.id}`;
        await ctx.prisma.endpoint.create({
          data: {
            id: endpointId,
            applicationId: owner.id,
            url: 'https://example.com/hook',
            secret: 'whsec_test',
          },
        });
        const event = await ctx.prisma.event.create({
          data: {
            applicationId: owner.id,
            eventType: 'order.paid',
            payload: {},
          },
        });
        await ctx.prisma.delivery.createMany({
          data: rows.map((row) => ({ ...row, eventId: event.id, endpointId })),
        });
      },
      get: (owner, query) =>
        ctx
          .http()
          .get(`/v1/endpoints/ep-${owner.id}/deliveries`)
          .query(query)
          .set(owner.auth),
      async remove(_owner, id) {
        await ctx.prisma.delivery.delete({ where: { id } });
      },
    },
    {
      name: 'GET /v1/applications',
      tenantScoped: false,
      async seed(_owner, rows) {
        await ctx.prisma.application.createMany({
          data: rows.map((row) => ({
            ...row,
            name: row.id,
            apiKeyHash: `hash-${row.id}`,
            apiKeyPrefix: 'hr_test',
          })),
        });
      },
      get: (_owner, query) =>
        ctx.http().get('/v1/applications').query(query).set(adminAuth),
      async remove(_owner, id) {
        await ctx
          .http()
          .delete(`/v1/applications/${id}`)
          .set(adminAuth)
          .expect(204);
      },
    },
  ];

  describe.each(lists)('$name', (list) => {
    let me: Tenant;
    let other: Tenant;

    beforeEach(async () => {
      await resetDatabase(ctx.prisma);
      if (list.tenantScoped) {
        me = await createTenant('me');
        other = await createTenant('other');
      } else {
        // Seeding applications must not add applications of its own.
        me = other = { id: 'admin', auth: adminAuth };
      }
    });

    const read = async (
      owner: Tenant,
      query: Record<string, string | number>,
    ): Promise<Page> => (await list.get(owner, query).expect(200)).body;

    it('goes on after the row the cursor points at was deleted', async () => {
      await list.seed(
        me,
        [1, 2, 3, 4, 5, 6].map((n) => ({ id: `row0${n}`, createdAt: at(n) })),
      );

      const first = await read(me, { limit: 2 });
      expect(idsOf(first)).toEqual(['row06', 'row05']);

      // row05 ends page 1: the cursor was made from it. Now it is gone.
      await list.remove(me, 'row05');

      const second = await read(me, { limit: 2, cursor: cursorOf(first) });
      expect(idsOf(second)).toEqual(['row04', 'row03']);

      const third = await read(me, { limit: 2, cursor: cursorOf(second) });
      expect(idsOf(third)).toEqual(['row02', 'row01']);
      expect(third.nextCursor).toBeNull();
    });

    // Newest first, and by id (descending) among rows created in the same
    // millisecond. Note row07 is the oldest although its id is the highest, and
    // row06 and row04/row02 are 1 ms apart.
    const TIES: Row[] = [
      { id: 'row02', createdAt: at(20, 123) },
      { id: 'row07', createdAt: at(10, 123) },
      { id: 'row05', createdAt: at(30, 456) },
      { id: 'row04', createdAt: at(20, 123) },
      { id: 'row01', createdAt: at(30, 456) },
      { id: 'row06', createdAt: at(20, 124) },
      { id: 'row03', createdAt: at(30, 456) },
    ];
    const TIES_NEWEST_FIRST = [
      'row05',
      'row03',
      'row01',
      'row06',
      'row04',
      'row02',
      'row07',
    ];

    it.each([1, 2, 3, 4, 7, 8])(
      'walks rows that share a createdAt exactly once (limit %i)',
      async (limit) => {
        await list.seed(me, TIES);

        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          // A cursor that doesn't move on must fail the test, not loop forever.
          expect(pages).toBeLessThan(TIES_NEWEST_FIRST.length);
          const page: Page = await read(me, {
            limit,
            ...(cursor ? { cursor } : {}),
          });
          expect(page.data.length).toBeGreaterThan(0);
          seen.push(...idsOf(page));
          cursor = page.nextCursor;
          pages++;
        } while (cursor);

        expect(seen).toEqual(TIES_NEWEST_FIRST);
        expect(pages).toBe(Math.ceil(TIES_NEWEST_FIRST.length / limit));
      },
    );

    if (list.tenantScoped) {
      it("treats another tenant's cursor as a bare position: nothing is looked up or revealed", async () => {
        // The two tenants' rows interleave in time: mine at even seconds,
        // theirs at odd seconds.
        await list.seed(
          me,
          [10, 8, 6, 4, 2].map((s) => ({ id: `mine${s}`, createdAt: at(s) })),
        );
        await list.seed(
          other,
          [9, 7, 5, 3, 1].map((s) => ({ id: `theirs${s}`, createdAt: at(s) })),
        );

        const mineFirst = await read(me, { limit: 2 });
        expect(idsOf(mineFirst)).toEqual(['mine10', 'mine8']);

        // Their list, from my position: only their rows older than mine8.
        const withMyCursor = () =>
          read(other, { limit: 10, cursor: cursorOf(mineFirst) });
        const olderThanMine8 = ['theirs7', 'theirs5', 'theirs3', 'theirs1'];
        expect(idsOf(await withMyCursor())).toEqual(olderThanMine8);

        // Nothing about my row is needed to answer: it can be gone.
        await list.remove(me, 'mine8');
        expect(idsOf(await withMyCursor())).toEqual(olderThanMine8);
      });
    }

    it.each([
      ['arbitrary text', 'not-a-cursor'],
      ['a row id, which was the cursor before opaque cursors', 'row05'],
      ['not even base64url', 'a b+c/d=='],
      [
        'base64url of something that is not a cursor',
        Buffer.from('hello world').toString('base64url'),
      ],
    ])('rejects a malformed cursor (%s) with 400', async (_label, cursor) => {
      await list.seed(me, [{ id: 'row05', createdAt: at(5) }]);

      const res = await list.get(me, { cursor }).expect(400);
      expect(res.body.message).toMatch(/cursor/i);
    });
  });

  // The cursor's condition is merged into the list's own filter: later pages
  // must still honour it.
  describe('filters', () => {
    let me: Tenant;

    beforeEach(async () => {
      await resetDatabase(ctx.prisma);
      me = await createTenant('me');
    });

    const walk = async (
      path: string,
      query: Record<string, string | number>,
    ): Promise<string[][]> => {
      const pages: string[][] = [];
      let cursor: string | null = null;
      do {
        expect(pages.length).toBeLessThan(10);
        const res: { body: Page } = await ctx
          .http()
          .get(path)
          .query({ ...query, ...(cursor ? { cursor } : {}) })
          .set(me.auth)
          .expect(200);
        pages.push(idsOf(res.body));
        cursor = res.body.nextCursor;
      } while (cursor);
      return pages;
    };

    it('GET /v1/events?eventType= is applied to every page', async () => {
      // row06, row04, row02 are b.two; row05, row03, row01 are a.one.
      await ctx.prisma.event.createMany({
        data: [1, 2, 3, 4, 5, 6].map((n) => ({
          id: `row0${n}`,
          applicationId: me.id,
          eventType: n % 2 === 0 ? 'b.two' : 'a.one',
          payload: {},
          createdAt: at(n),
        })),
      });

      expect(
        await walk('/v1/events', { eventType: 'a.one', limit: 2 }),
      ).toEqual([['row05', 'row03'], ['row01']]);
    });

    it('GET /v1/endpoints/:id/deliveries?status= is applied to every page', async () => {
      const endpoint = await ctx.prisma.endpoint.create({
        data: {
          applicationId: me.id,
          url: 'https://example.com/hook',
          secret: 'whsec_test',
        },
      });
      const event = await ctx.prisma.event.create({
        data: { applicationId: me.id, eventType: 'order.paid', payload: {} },
      });
      // row06, row04, row02 are FAILED; row05, row03, row01 are SUCCEEDED.
      await ctx.prisma.delivery.createMany({
        data: [1, 2, 3, 4, 5, 6].map((n) => ({
          id: `row0${n}`,
          eventId: event.id,
          endpointId: endpoint.id,
          status: n % 2 === 0 ? ('FAILED' as const) : ('SUCCEEDED' as const),
          createdAt: at(n),
        })),
      });

      expect(
        await walk(`/v1/endpoints/${endpoint.id}/deliveries`, {
          status: 'FAILED',
          limit: 2,
        }),
      ).toEqual([['row06', 'row04'], ['row02']]);
    });
  });
});
