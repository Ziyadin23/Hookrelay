import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { EventsService } from '../src/events/events.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { DeliveryQueue } from '../src/queue/delivery-queue.js';
import {
  DELIVERY_QUEUE,
  DeliveryJobData,
} from '../src/queue/queue.constants.js';
import {
  appAuth,
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { flushTestRedis } from './helpers/test-redis.js';

/**
 * A replay reads the event, then reads which of its failed endpoints are
 * enabled. An endpoint deleted between those two reads must not be reported as
 * "disabled": it is simply gone.
 *
 * The window is made deterministic by running a hook right after the replay has
 * read the event (`get` is what it calls first). The hook deletes the endpoint
 * and commits, so the next read sees it gone. No sleeps, no timing.
 */
class EventsServiceWithHook extends EventsService {
  /** Runs once, right after the next event read. */
  static afterEventRead: (() => Promise<void>) | undefined;

  override async get(applicationId: string, id: string) {
    const event = await super.get(applicationId, id);
    const hook = EventsServiceWithHook.afterEventRead;
    EventsServiceWithHook.afterEventRead = undefined;
    await hook?.();
    return event;
  }
}

describe('POST /v1/events/:id/replay when an endpoint is deleted after the event is read', () => {
  let ctx: TestContext;
  let queue: Queue<DeliveryJobData>;
  let auth: { Authorization: string };

  beforeAll(async () => {
    await flushTestRedis();
    ctx = await createTestApp((builder) =>
      builder.overrideProvider(EventsService).useFactory({
        factory: (prisma: PrismaService, deliveryQueue: DeliveryQueue) =>
          new EventsServiceWithHook(prisma, deliveryQueue),
        inject: [PrismaService, DeliveryQueue],
      }),
    );
    queue = ctx.app.get<Queue<DeliveryJobData>>(getQueueToken(DELIVERY_QUEUE));
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    await queue.drain(true);
    auth = appAuth((await createApplication(ctx)).apiKey);
  });
  afterEach(() => {
    EventsServiceWithHook.afterEventRead = undefined;
  });
  afterAll(async () => {
    await ctx.app.close();
    await flushTestRedis();
  });

  const createEndpoint = async () =>
    (
      await ctx
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: 'https://example.com/hook' })
        .expect(201)
    ).body as { id: string };

  /** An event whose deliveries to every endpoint are dead-lettered. */
  const createFailedEvent = async () => {
    const eventId = (
      await ctx
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType: 'order.paid', payload: { orderId: 42 } })
        .expect(202)
    ).body.id as string;
    await ctx.prisma.delivery.updateMany({
      data: { status: 'FAILED', nextAttemptAt: null, completedAt: new Date() },
    });
    await queue.drain(true); // the jobs from ingestion are not wanted below
    return eventId;
  };

  const replay = (eventId: string) =>
    ctx.http().post(`/v1/events/${eventId}/replay`).set(auth);

  it('does not list the deleted endpoint as disabled', async () => {
    const doomed = await createEndpoint();
    const eventId = await createFailedEvent();
    EventsServiceWithHook.afterEventRead = async () => {
      await ctx.prisma.endpoint.delete({ where: { id: doomed.id } });
    };

    const res = await replay(eventId).expect(202);

    expect(res.body).toEqual({ data: [], skippedDisabledEndpointIds: [] });
    expect(await queue.getJobs()).toEqual([]);
  });

  it('still lists an endpoint that exists and is disabled, next to a deleted one', async () => {
    const doomed = await createEndpoint();
    const disabled = await createEndpoint();
    const kept = await createEndpoint();
    const eventId = await createFailedEvent();
    await ctx.prisma.endpoint.update({
      where: { id: disabled.id },
      data: { enabled: false },
    });
    EventsServiceWithHook.afterEventRead = async () => {
      await ctx.prisma.endpoint.delete({ where: { id: doomed.id } });
    };

    const res = await replay(eventId).expect(202);

    expect(res.body).toEqual({
      data: [expect.objectContaining({ endpointId: kept.id, isReplay: true })],
      skippedDisabledEndpointIds: [disabled.id],
    });
  });
});
