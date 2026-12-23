import { TestingModule } from '@nestjs/testing';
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

interface Row {
  id: string;
  eventId: string;
  isReplay: boolean;
  status: string;
  hasNewerDelivery: boolean;
}

interface Page {
  data: Row[];
  nextCursor: string | null;
}

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

/**
 * `hasNewerDelivery` on GET /v1/endpoints/:id/deliveries (#74): a later delivery
 * of the same event to this endpoint exists, so the row is history (a FAILED one
 * has been replayed). A caller can't work that out from the rows it gets, because
 * a status filter or a page boundary can hide the later one.
 */
describe('Endpoint deliveries: hasNewerDelivery', () => {
  let ctx: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  let applicationId: string;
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
    const app = await createApplication(ctx);
    applicationId = app.id;
    auth = appAuth(app.apiKey);
  });
  afterAll(async () => {
    await worker.close();
    await ctx.app.close();
    await receiver.close();
    await flushTestRedis();
  });

  const createEndpoint = async (path = '/hook'): Promise<string> =>
    (
      await ctx
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: `${receiver.url}${path}` })
        .expect(201)
    ).body.id;

  const sendEvent = async (): Promise<string> =>
    (
      await ctx
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType: 'order.paid', payload: {} })
        .expect(202)
    ).body.id;

  /** An event with no deliveries, for tests that insert the delivery rows. */
  const insertEvent = async (): Promise<string> =>
    (
      await ctx.prisma.event.create({
        data: { applicationId, eventType: 'order.paid', payload: {} },
      })
    ).id;

  /** Waits until no delivery of the event is PENDING. */
  const settled = (eventId: string) =>
    waitFor(
      async () =>
        (await ctx.prisma.delivery.count({
          where: { eventId, status: 'PENDING' },
        })) === 0,
    );

  const list = async (
    endpointId: string,
    query: Record<string, string | number> = {},
  ): Promise<Page> =>
    (
      await ctx
        .http()
        .get(`/v1/endpoints/${endpointId}/deliveries`)
        .query(query)
        .set(auth)
        .expect(200)
    ).body;

  it('is false on a failed delivery that was never replayed', async () => {
    const endpoint = await createEndpoint();
    receiver.respondWith({ status: 410 });
    const eventId = await sendEvent();
    await settled(eventId);

    const { data } = await list(endpoint, { status: 'FAILED' });

    expect(data).toEqual([
      expect.objectContaining({ eventId, hasNewerDelivery: false }),
    ]);
  });

  it('is true on the old FAILED row after a successful replay, which ?status=FAILED leaves out', async () => {
    const endpoint = await createEndpoint();
    receiver.respondWith({ status: 410 });
    const eventId = await sendEvent();
    await settled(eventId);
    receiver.respondWith({ status: 200 });
    await ctx.http().post(`/v1/events/${eventId}/replay`).set(auth).expect(202);
    await settled(eventId);

    const failed = await list(endpoint, { status: 'FAILED' });
    const succeeded = await list(endpoint, { status: 'SUCCEEDED' });

    expect(failed.data).toEqual([
      expect.objectContaining({ isReplay: false, hasNewerDelivery: true }),
    ]);
    expect(succeeded.data).toEqual([
      expect.objectContaining({ isReplay: true, hasNewerDelivery: false }),
    ]);
  });

  it('judges each endpoint on its own: a replay to one does not mark the other', async () => {
    const replayedTo = await createEndpoint('/a');
    const leftAlone = await createEndpoint('/b');
    receiver.respondWith({ status: 410 });
    const eventId = await sendEvent();
    await settled(eventId);
    await ctx
      .http()
      .post(`/v1/events/${eventId}/endpoints/${replayedTo}/replay`)
      .set(auth)
      .expect(202);
    await settled(eventId);

    const marked = await list(replayedTo, { status: 'FAILED' });
    const unmarked = await list(leftAlone, { status: 'FAILED' });

    // The replay failed as well: newest first, the replay and then the old row.
    expect(marked.data.map((d) => d.hasNewerDelivery)).toEqual([false, true]);
    expect(unmarked.data.map((d) => d.hasNewerDelivery)).toEqual([false]);
  });

  it('looks at every delivery of the event, whatever the page and the filter show', async () => {
    const endpoint = await createEndpoint();
    const replayed = await insertEvent();
    const other = await insertEvent();
    // Newest first: d4 (SUCCEEDED), then the FAILED d3, d2, d1.
    await ctx.prisma.delivery.createMany({
      data: [
        { id: 'd1', eventId: replayed, status: 'FAILED' as const, second: 1 },
        { id: 'd2', eventId: other, status: 'FAILED' as const, second: 2 },
        { id: 'd3', eventId: replayed, status: 'FAILED' as const, second: 3 },
        {
          id: 'd4',
          eventId: replayed,
          status: 'SUCCEEDED' as const,
          second: 4,
        },
      ].map(({ second, ...row }) => ({
        ...row,
        endpointId: endpoint,
        createdAt: at(second),
      })),
    });

    const seen: [string, boolean][] = [];
    let cursor: string | null = null;
    do {
      const page: Page = await list(endpoint, {
        status: 'FAILED',
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      for (const d of page.data) seen.push([d.id, d.hasNewerDelivery]);
      cursor = page.nextCursor;
    } while (cursor);

    expect(seen).toEqual([
      ['d3', true], // the newer d4 is filtered out
      ['d2', false], // another event's deliveries don't count
      ['d1', true],
    ]);
  });

  it('lets the id decide between two deliveries of the same millisecond', async () => {
    const endpoint = await createEndpoint();
    const eventId = await insertEvent();
    await ctx.prisma.delivery.createMany({
      data: ['tie-1', 'tie-2'].map((id) => ({
        id,
        eventId,
        endpointId: endpoint,
        status: 'FAILED' as const,
        createdAt: at(1),
      })),
    });

    const { data } = await list(endpoint);

    expect(data.map((d) => [d.id, d.hasNewerDelivery])).toEqual([
      ['tie-2', false], // listed first: the newer of the two
      ['tie-1', true],
    ]);
  });

  it("answers 404 to another application's request", async () => {
    const endpoint = await createEndpoint();
    const stranger = appAuth((await createApplication(ctx, 'Other')).apiKey);

    await ctx
      .http()
      .get(`/v1/endpoints/${endpoint}/deliveries`)
      .query({ status: 'FAILED' })
      .set(stranger)
      .expect(404);
  });
});
