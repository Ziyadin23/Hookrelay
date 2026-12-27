import {
  ENDPOINT_DISABLED_EVENT_TYPE,
  isSubscribed,
  subscribedTo,
} from '../src/events/subscription.js';
import {
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';

/**
 * The rule of who is subscribed has two forms: a query (ingestion picks the
 * endpoints in the database) and a function (the replay of missed events picks
 * the events in code). This asks both about the same endpoints in real
 * Postgres, so that they can't drift apart.
 */
describe('Who is subscribed to an event type', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it.each([
    'order.paid',
    'order.refunded',
    'order',
    'something.else',
    ENDPOINT_DISABLED_EVENT_TYPE,
  ])('the query and the function agree about %s', async (eventType) => {
    const { id: applicationId } = await createApplication(ctx);
    const eventTypeLists = [
      [],
      ['order.paid'],
      ['order.refunded'],
      ['order.paid', 'order.refunded'],
      ['order'],
      [ENDPOINT_DISABLED_EVENT_TYPE],
    ];
    for (const eventTypes of eventTypeLists) {
      await ctx.prisma.endpoint.create({
        data: { applicationId, eventTypes, secret: 'not-used' },
      });
    }
    const all = await ctx.prisma.endpoint.findMany({
      where: { applicationId },
    });

    const fromQuery = await ctx.prisma.endpoint.findMany({
      where: { applicationId, ...subscribedTo(eventType) },
    });

    const fromFunction = all.filter((e) =>
      isSubscribed(e.eventTypes, eventType),
    );
    const ids = (endpoints: { id: string }[]) =>
      endpoints.map((e) => e.id).sort();
    expect(ids(fromQuery)).toEqual(ids(fromFunction));
    // Something to compare: never "both picked nothing".
    expect(fromFunction.length).toBeGreaterThan(0);
  });
});
