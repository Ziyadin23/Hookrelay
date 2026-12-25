import { ConfigService } from '@nestjs/config';
import { TestingModule } from '@nestjs/testing';
import { Agent } from 'undici';
import { WEBHOOK_AGENT } from '../src/delivery/webhook-agents.js';
import {
  createDnsResolver,
  type Resolver,
} from '../src/security/dns-resolver.js';
import { createGuardedLookup } from '../src/security/guarded-lookup.js';
import { configWith } from './helpers/config-override.js';
import { FakeDnsServer } from './helpers/fake-dns-server.js';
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

/** As many as one endpoint may have in flight (ENDPOINT_MAX_CONCURRENCY). */
const STUCK_SENDS = 5;

/**
 * A customer's name server that never answers must not delay anyone else (#125).
 * The real worker, resolving with the resolver it uses in production, pointed at
 * a name server of the test's.
 */
describe('a name server that never answers (API + worker)', () => {
  let api: TestContext;
  let worker: TestingModule;
  let nameServer: FakeDnsServer;
  let healthy: MockReceiver;
  /** Host names the worker's connections asked to have resolved. */
  const resolving: string[] = [];

  beforeAll(async () => {
    await flushTestRedis();
    healthy = await MockReceiver.start();
    nameServer = await FakeDnsServer.start(({ name }) =>
      name.endsWith('.silent.test') ? 'silent' : { a: ['127.0.0.1'] },
    );
    const production = createDnsResolver({ servers: [nameServer.address] });
    const resolve: Resolver = (hostname, options) => {
      resolving.push(hostname);
      return production(hostname, options);
    };
    api = await createTestApp();
    worker = await createTestWorker((b) =>
      b
        .overrideProvider(ConfigService)
        .useValue(
          configWith({
            // Room beside the stuck attempts: what must not stall the healthy
            // one is DNS, not a lack of worker slots.
            WORKER_CONCURRENCY: '10',
            // The production default, so the lookup's own deadline (5 s) is
            // what ends a stuck send.
            DELIVERY_TIMEOUT_MS: '10000',
            RETRY_SCHEDULE: '1h', // no retries during the test
          }),
        )
        // The production guard, except that the receiver's 127.0.0.1 is let in.
        .overrideProvider(WEBHOOK_AGENT)
        .useValue(
          new Agent({
            allowH2: false,
            connect: {
              lookup: createGuardedLookup(resolve, (ip) => ip !== '127.0.0.1'),
            },
          }),
        ),
    );
  });
  afterAll(async () => {
    await resetDatabase(api.prisma, worker);
    await worker.close();
    await api.app.close();
    await healthy.close();
    await nameServer.close();
    await flushTestRedis();
  });

  /** An application with one endpoint, and a way to send it an event. */
  async function tenantWithEndpoint(url: string) {
    const auth = appAuth((await createApplication(api)).apiKey);
    const { body: endpoint } = await api
      .http()
      .post('/v1/endpoints')
      .set(auth)
      .send({ url })
      .expect(201);
    const sendEvent = () =>
      api
        .http()
        .post('/v1/events')
        .set(auth)
        .send({ eventType: 'a.b', payload: {} })
        .expect(202);
    return { endpointId: endpoint.id as string, sendEvent };
  }

  const attemptsTo = (endpointId: string) =>
    api.prisma.deliveryAttempt.findMany({
      where: { delivery: { endpointId } },
    });

  it("doesn't delay another application's delivery, and ends as a retryable DNS timeout", async () => {
    const stuck = await tenantWithEndpoint('http://hooks.silent.test/hook');
    const fine = await tenantWithEndpoint(
      `http://healthy.test:${new URL(healthy.url).port}/hook`,
    );
    for (let i = 0; i < STUCK_SENDS; i++) await stuck.sendEvent();
    await waitFor(
      async () =>
        resolving.filter((h) => h === 'hooks.silent.test').length ===
        STUCK_SENDS,
    );

    await fine.sendEvent();

    await waitFor(async () => healthy.requests.length === 1, {
      timeoutMs: 2000,
    });
    // ...and the others are still waiting for their name server.
    expect(await attemptsTo(stuck.endpointId)).toEqual([]);

    const attempts = await waitFor(
      async () => {
        const all = await attemptsTo(stuck.endpointId);
        return all.length === STUCK_SENDS && all;
      },
      { timeoutMs: 9000 },
    );
    for (const attempt of attempts) {
      expect(attempt).toMatchObject({
        outcome: 'RETRYABLE_FAILURE',
        statusCode: null,
        error: 'ETIMEOUT: Could not resolve host "hooks.silent.test"',
      });
    }
  });
});
