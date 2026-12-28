import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import type { Test } from 'supertest';
import { ApplicationsService } from '../src/applications/applications.service.js';
import { EndpointsService } from '../src/endpoints/endpoints.service.js';
import {
  DELIVERY_QUEUE,
  DeliveryJobData,
} from '../src/queue/queue.constants.js';
import { holdTransaction, waitForBlockedQuery } from './helpers/pg-locks.js';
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
 * A history of hundreds of thousands of deliveries can't be deleted in one
 * transaction: Prisma gives up on one after 5 s (#185). So it goes in batches,
 * each committed on its own, and only then the endpoint or application itself.
 *
 * The tests use a batch size of a few rows, and triggers that watch the deletes.
 */
describe('Deleting an endpoint or an application with a history', () => {
  let ctx: TestContext;
  let queue: Queue<DeliveryJobData>;
  let endpoints: EndpointsService;
  let applications: ApplicationsService;

  beforeAll(async () => {
    await flushTestRedis();
    ctx = await createTestApp();
    queue = ctx.app.get<Queue<DeliveryJobData>>(getQueueToken(DELIVERY_QUEUE));
    endpoints = ctx.app.get(EndpointsService);
    applications = ctx.app.get(ApplicationsService);
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    await queue.drain(true);
  });
  afterEach(async () => {
    await sql('DROP TRIGGER IF EXISTS note_delete ON deliveries');
    await sql('DROP TRIGGER IF EXISTS note_delete ON events');
    await sql('DROP TRIGGER IF EXISTS cut_off ON deliveries');
    await sql('DROP TRIGGER IF EXISTS cut_off ON events');
    await sql('DROP FUNCTION IF EXISTS note_delete, cut_off');
    await sql('DROP TABLE IF EXISTS deleted_rows');
    await sql('DROP SEQUENCE IF EXISTS rows_so_far');
  });
  afterAll(async () => {
    await ctx.app.close();
    await flushTestRedis();
  });

  const sql = (statement: string) => ctx.prisma.$executeRawUnsafe(statement);

  /**
   * An application with `endpointCount` endpoints and `eventCount` events, each
   * delivered to every endpoint in one attempt.
   */
  async function seed({ endpointCount = 1, eventCount = 10 } = {}) {
    const application = await createApplication(ctx);
    const endpointIds: string[] = [];
    for (let i = 0; i < endpointCount; i++) {
      const { id } = await ctx.prisma.endpoint.create({
        data: {
          applicationId: application.id,
          url: 'https://example.com/hook',
          secret: 'not used: nothing is sent',
        },
      });
      endpointIds.push(id);
    }
    for (let i = 0; i < eventCount; i++) {
      await ctx.prisma.event.create({
        data: {
          applicationId: application.id,
          eventType: 'order.paid',
          payload: { order: i },
          deliveries: {
            create: endpointIds.map((endpointId) => ({
              endpointId,
              status: 'SUCCEEDED' as const,
              attemptCount: 1,
              attempts: {
                create: {
                  attemptNumber: 1,
                  outcome: 'SUCCESS' as const,
                  responseTimeMs: 1,
                },
              },
            })),
          },
        },
      });
    }
    return { ...application, endpointIds };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The two deletes, as requests (supertest sends one on `.then`). */
  const deletes: [string, (app: Seeded) => Test][] = [
    [
      'an endpoint',
      (app) =>
        ctx
          .http()
          .delete(`/v1/endpoints/${app.endpointIds[0]}`)
          .set(appAuth(app.apiKey)),
    ],
    [
      'an application',
      (app) => ctx.http().delete(`/v1/applications/${app.id}`).set(adminAuth),
    ],
  ];

  /** What is left of one application's history. */
  const rowsOf = async (applicationId: string) => ({
    endpoints: await ctx.prisma.endpoint.count({ where: { applicationId } }),
    events: await ctx.prisma.event.count({ where: { applicationId } }),
    deliveries: await ctx.prisma.delivery.count({
      where: { event: { applicationId } },
    }),
    attempts: await ctx.prisma.deliveryAttempt.count({
      where: { delivery: { event: { applicationId } } },
    }),
  });

  /**
   * From here on, every deleted delivery and event is written down with the
   * transaction that deleted it.
   */
  async function watchDeletes() {
    await sql('CREATE TABLE deleted_rows (table_name text, txid bigint)');
    await sql(`CREATE FUNCTION note_delete() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN
        INSERT INTO deleted_rows VALUES (TG_TABLE_NAME, txid_current());
        RETURN OLD;
      END $$`);
    for (const table of ['deliveries', 'events']) {
      await sql(`CREATE TRIGGER note_delete BEFORE DELETE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION note_delete()`);
    }
  }

  /** How many rows of `table` each transaction deleted, smallest first. */
  async function deletedPerTransaction(table: 'deliveries' | 'events') {
    const rows = await ctx.prisma.$queryRaw<{ deleted: number }[]>`
      SELECT count(*)::int AS deleted FROM deleted_rows
      WHERE table_name = ${table} GROUP BY txid ORDER BY deleted`;
    return rows.map((row) => row.deleted);
  }

  it("deletes an endpoint's deliveries a batch per transaction", async () => {
    const mine = await seed({ endpointCount: 2 });
    const other = await seed();
    await watchDeletes();

    await endpoints.remove(mine.id, mine.endpointIds[0], 3);

    // 10 deliveries, at most 3 in one transaction.
    expect(await deletedPerTransaction('deliveries')).toEqual([1, 3, 3, 3]);
    // The events and everything of the other endpoint are still there.
    expect(await rowsOf(mine.id)).toEqual({
      endpoints: 1,
      events: 10,
      deliveries: 10,
      attempts: 10,
    });
    expect(await rowsOf(other.id)).toEqual({
      endpoints: 1,
      events: 10,
      deliveries: 10,
      attempts: 10,
    });
  });

  it("deletes an application's deliveries and events a batch per transaction", async () => {
    const mine = await seed({ endpointCount: 2, eventCount: 5 });
    const other = await seed();
    await watchDeletes();

    await applications.remove(mine.id, 3);

    // One endpoint at a time: 3 and 2 of the first one's 5, then the same of
    // the second one's.
    expect(await deletedPerTransaction('deliveries')).toEqual([2, 2, 3, 3]);
    expect(await deletedPerTransaction('events')).toEqual([2, 3]);
    expect(await rowsOf(mine.id)).toEqual({
      endpoints: 0,
      events: 0,
      deliveries: 0,
      attempts: 0,
    });
    expect(
      await ctx.prisma.application.findMany({ select: { id: true } }),
    ).toEqual([{ id: other.id }]);
    expect(await rowsOf(other.id)).toEqual({
      endpoints: 1,
      events: 10,
      deliveries: 10,
      attempts: 10,
    });
  });

  it.each(deletes)(
    'deleting %s does not wait for a recording worker before it deletes the rest',
    async (_what, request) => {
      const app = await seed();
      const oldest = await ctx.prisma.delivery.findFirstOrThrow({
        orderBy: { createdAt: 'asc' },
      });
      // A worker holds a delivery's row while it records an attempt.
      const worker = await holdTransaction(ctx.prisma, (tx) =>
        tx.delivery.update({
          where: { id: oldest.id },
          data: { lastError: 'HTTP 500' },
        }),
      );
      // supertest sends lazily: `.then` is what starts the request.
      const deleting = request(app).then((res) => res);
      try {
        await waitForBlockedQuery(ctx.prisma); // only that one row is left
        expect(await ctx.prisma.delivery.count()).toBe(1);
      } finally {
        worker.commit();
      }
      await worker.done;

      expect((await deleting).status).toBe(204);
      expect(await ctx.prisma.delivery.count()).toBe(0);
    },
  );

  // The batches pass over what is locked and leave it to the delete's last
  // transaction. A worker's record() locks a delivery row and then its
  // endpoint row, so that transaction must take the deliveries before the
  // application, or the two deadlock. To get the delivery that far here,
  // something else holds its event as well (a replay being inserted does), and
  // the batches of events pass over it too.
  it("keeps the worker's lock order for what the batches of an application passed over", async () => {
    const app = await seed({ eventCount: 1 });
    const delivery = await ctx.prisma.delivery.findFirstOrThrow();
    const worker = await holdTransaction(ctx.prisma, async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM events WHERE id = ${delivery.eventId} FOR KEY SHARE`;
      await tx.delivery.update({
        where: { id: delivery.id },
        data: { lastError: 'HTTP 500' },
      });
    });
    const deleting = ctx
      .http()
      .delete(`/v1/applications/${app.id}`)
      .set(adminAuth)
      .then((res) => res);
    try {
      await waitForBlockedQuery(ctx.prisma); // it waits for the delivery row
      // Returns at once: the delete holds neither the endpoint row nor the
      // application row yet.
      await worker.tx.endpoint.update({
        where: { id: app.endpointIds[0] },
        data: { consecutiveFailures: { increment: 1 } },
      });
    } finally {
      worker.commit();
    }
    await worker.done;

    expect((await deleting).status).toBe(204);
    expect(await ctx.prisma.application.count()).toBe(0);
  });

  it.each(deletes)(
    'lets two deletes of %s run at the same time',
    async (_what, request) => {
      const app = await seed();
      const deleteIt = () => request(app).then((res) => res.status);
      // Holds both of them back until the two are under way.
      const delivery = await ctx.prisma.delivery.findFirstOrThrow();
      const worker = await holdTransaction(ctx.prisma, (tx) =>
        tx.delivery.update({
          where: { id: delivery.id },
          data: { lastError: 'HTTP 500' },
        }),
      );
      let both: Promise<number>[] = [];
      try {
        both = [deleteIt()];
        await waitForBlockedQuery(ctx.prisma);
        both.push(deleteIt());
        await waitForBlockedQuery(ctx.prisma, 2);
      } finally {
        worker.commit();
      }
      await worker.done;

      // One deleted it; for the other it was gone by then.
      expect((await Promise.all(both)).sort()).toEqual([204, 404]);
      expect(await rowsOf(app.id)).toMatchObject({
        endpoints: 0,
        deliveries: 0,
      });
    },
  );

  /** The `nth` row of `table` that is deleted fails the statement, once. */
  async function cutOffAt(table: 'deliveries' | 'events', nth: number) {
    // A sequence is not rolled back, so the next try gets past the row.
    await sql('CREATE SEQUENCE rows_so_far');
    await sql(`CREATE FUNCTION cut_off() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN
        IF nextval('rows_so_far') = ${nth} THEN
          RAISE EXCEPTION 'cut off by the test';
        END IF;
        RETURN OLD;
      END $$`);
    await sql(`CREATE TRIGGER cut_off BEFORE DELETE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION cut_off()`);
  }

  it('keeps what it deleted when a delete of an endpoint is cut off, and finishes when asked again', async () => {
    const app = await seed();
    const [endpointId] = app.endpointIds;
    await cutOffAt('deliveries', 8); // in the third batch of 3

    await expect(endpoints.remove(app.id, endpointId, 3)).rejects.toThrow(
      'cut off by the test',
    );
    expect(await rowsOf(app.id)).toMatchObject({
      endpoints: 1,
      deliveries: 4, // two batches stay deleted
    });

    await endpoints.remove(app.id, endpointId, 3);
    expect(await rowsOf(app.id)).toMatchObject({
      endpoints: 0,
      deliveries: 0,
    });
  });

  it('keeps what it deleted when a delete of an application is cut off, and finishes when asked again', async () => {
    const app = await seed();
    await cutOffAt('events', 8); // in the third batch of 3

    await expect(applications.remove(app.id, 3)).rejects.toThrow(
      'cut off by the test',
    );
    expect(await rowsOf(app.id)).toMatchObject({ events: 4, deliveries: 0 });
    // The application is still there, but its key was replaced first.
    await ctx.http().get('/v1/endpoints').set(appAuth(app.apiKey)).expect(401);

    await applications.remove(app.id, 3);
    expect(await ctx.prisma.application.count()).toBe(0);
    expect(await ctx.prisma.event.count()).toBe(0);
  });

  it("answers 404 for another application's endpoint and deletes nothing", async () => {
    const mine = await seed();
    const theirs = await seed();
    const [theirEndpoint] = theirs.endpointIds;

    await ctx
      .http()
      .delete(`/v1/endpoints/${theirEndpoint}`)
      .set(appAuth(mine.apiKey))
      .expect(404);
    // The statements that delete are limited to the application themselves,
    // too: pretend that the check before them passed.
    endpoints.get = async () => ({}) as never;
    try {
      await expect(
        endpoints.remove(mine.id, theirEndpoint, 3),
      ).rejects.toMatchObject({ code: 'P2025' });
    } finally {
      delete (endpoints as Partial<EndpointsService>).get; // the real one again
    }

    expect(await rowsOf(theirs.id)).toEqual({
      endpoints: 1,
      events: 10,
      deliveries: 10,
      attempts: 10,
    });
  });
});
