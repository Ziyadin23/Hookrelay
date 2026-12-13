import { TestingModule } from '@nestjs/testing';
import {
  BlockedUrlError,
  UnresolvableHostError,
  UrlPolicy,
} from '../src/security/url-policy.js';
import { dnsNotFound, FakeDns } from './helpers/fake-dns.js';
import { MockReceiver } from './helpers/mock-receiver.js';
import { strictUrlPolicy, strictWithDns } from './helpers/strict-url-policy.js';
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

/**
 * Runs API and worker with the production setting ALLOW_PRIVATE_URLS=false, and
 * a DNS server the test controls: no test here touches real DNS.
 */
describe('SSRF guard', () => {
  let api: TestContext;
  let worker: TestingModule;
  let receiver: MockReceiver;
  let auth: { Authorization: string };
  const dns = new FakeDns();

  beforeAll(async () => {
    await flushTestRedis();
    receiver = await MockReceiver.start();
    api = await createTestApp((b) => strictWithDns(b, dns.resolve));
    worker = await createTestWorker((b) => strictWithDns(b, dns.resolve));
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    receiver.reset();
    dns.reset(['127.0.0.1']); // unless a test says otherwise, every name means loopback
    auth = appAuth((await createApplication(api)).apiKey);
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await receiver.close();
    await flushTestRedis();
  });

  const postEvent = () =>
    api
      .http()
      .post('/v1/events')
      .set(auth)
      .send({ eventType: 'a.b', payload: {} })
      .expect(202);

  /** The endpoint's delivery once it is no longer PENDING, with its attempts. */
  const settledDelivery = async (endpointId: string) =>
    (await api.prisma.delivery.findFirst({
      where: { endpointId, status: { not: 'PENDING' } },
      include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
    })) ?? undefined;

  it.each([
    'http://127.0.0.1:8080/hook',
    'http://localhost/hook',
    'http://[::1]/hook',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/internal',
    'http://192.168.1.1/',
    'http://[::ffff:127.0.0.1]/',
    'http://0.0.0.0/',
  ])('refuses to create an endpoint for %s', async (url) => {
    const res = await api
      .http()
      .post('/v1/endpoints')
      .set(auth)
      .send({ url })
      .expect(400);
    expect(res.body.message).toMatch(/private or reserved address/);
  });

  it('accepts a public address', async () => {
    await api
      .http()
      .post('/v1/endpoints')
      .set(auth)
      .send({ url: 'https://93.184.215.14/hook' })
      .expect(201);
  });

  it('refuses to change an endpoint to a private address', async () => {
    const { body } = await api
      .http()
      .post('/v1/endpoints')
      .set(auth)
      .send({ url: 'https://93.184.215.14/hook' })
      .expect(201);
    await api
      .http()
      .patch(`/v1/endpoints/${body.id}`)
      .set(auth)
      .send({ url: 'http://127.0.0.1/hook' })
      .expect(400);
  });

  it('checks again at send time and never contacts a private address', async () => {
    // As if the endpoint was saved before its DNS started pointing inside.
    const app = await api.prisma.application.findFirstOrThrow();
    const endpoint = await api.prisma.endpoint.create({
      data: {
        applicationId: app.id,
        url: `${receiver.url}/hook`,
        secret: 'whsec_dGVzdA==',
      },
    });

    await api
      .http()
      .post('/v1/events')
      .set(auth)
      .send({ eventType: 'a.b', payload: {} })
      .expect(202);

    const delivery = await waitFor(async () => {
      const d = await api.prisma.delivery.findFirst({
        where: { endpointId: endpoint.id, status: 'FAILED' },
        include: { attempts: true },
      });
      return d ?? undefined;
    });
    expect(delivery.attempts).toEqual([
      expect.objectContaining({
        outcome: 'PERMANENT_FAILURE', // retrying won't make it allowed
        statusCode: null,
        error: expect.stringMatching(
          /^Blocked: URL resolves to a private or reserved address/,
        ),
      }),
    ]);
    expect(receiver.requests).toHaveLength(0);
    expect(dns.asked).toEqual([]); // an IP literal is judged as written, without DNS
  });

  it('retries when DNS fails at send time, like any other network error', async () => {
    // As if the endpoint's DNS broke after it was saved.
    dns.answer = dnsNotFound('hookrelay-test.invalid');
    const app = await api.prisma.application.findFirstOrThrow();
    const endpoint = await api.prisma.endpoint.create({
      data: {
        applicationId: app.id,
        url: 'https://hookrelay-test.invalid/hook',
        secret: 'whsec_dGVzdA==',
      },
    });

    await api
      .http()
      .post('/v1/events')
      .set(auth)
      .send({ eventType: 'a.b', payload: {} })
      .expect(202);

    const delivery = await waitFor(async () => {
      const d = await api.prisma.delivery.findFirst({
        where: { endpointId: endpoint.id, status: 'FAILED' },
        include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
      });
      return d ?? undefined;
    });
    // Every attempt the retry schedule allows (4 in tests), not one permanent failure.
    expect(delivery.attempts).toHaveLength(4);
    for (const attempt of delivery.attempts) {
      expect(attempt).toMatchObject({
        outcome: 'RETRYABLE_FAILURE',
        statusCode: null,
        error: expect.stringMatching(/resolve/i),
      });
    }
  });

  it.each([
    {
      name: 'loopback',
      answer: ['127.0.0.1'],
      shown: '127.0.0.1',
    },
    {
      name: 'a public address together with the cloud metadata address',
      answer: ['93.184.215.14', '169.254.169.254'],
      shown: '169.254.169.254',
    },
  ])(
    'never connects to a name that resolves to $name when the worker connects, though it was public when saved',
    async ({ answer, shown }) => {
      const port = new URL(receiver.url).port;
      dns.answer = ['93.184.215.14'];
      const { body: endpoint } = await api
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url: `http://rebind.test:${port}/hook` })
        .expect(201);

      dns.answer = answer; // DNS changed its mind after the endpoint was saved
      await postEvent();

      const delivery = await waitFor(() => settledDelivery(endpoint.id));
      expect(receiver.requests).toHaveLength(0);
      expect(delivery.attempts).toEqual([
        expect.objectContaining({
          outcome: 'PERMANENT_FAILURE', // retrying won't make it allowed
          statusCode: null,
          error: `Blocked: URL resolves to a private or reserved address (${shown})`,
        }),
      ]);
    },
  );
});

/**
 * The outcome follows the kind of error the URL policy throws, not the words
 * in its message: a DNS failure whose text happens to start with "Blocked:"
 * is still retryable, and a block with any wording is still permanent.
 */
describe('SSRF guard outcome does not depend on message text', () => {
  let api: TestContext;
  let worker: TestingModule;
  let auth: { Authorization: string };
  let policyError: Error;

  beforeAll(async () => {
    await flushTestRedis();
    const throwing = {
      assertAllowed: () => Promise.reject(policyError),
    } as unknown as UrlPolicy;
    api = await createTestApp((b) =>
      b.overrideProvider(UrlPolicy).useValue(strictUrlPolicy()),
    );
    worker = await createTestWorker((b) =>
      b.overrideProvider(UrlPolicy).useValue(throwing),
    );
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    auth = appAuth((await createApplication(api)).apiKey);
  });
  afterAll(async () => {
    await worker.close();
    await api.app.close();
    await flushTestRedis();
  });

  async function deliverAndGetAttempts() {
    const app = await api.prisma.application.findFirstOrThrow();
    const endpoint = await api.prisma.endpoint.create({
      data: {
        applicationId: app.id,
        url: 'https://example.com/hook',
        secret: 'whsec_dGVzdA==',
      },
    });
    await api
      .http()
      .post('/v1/events')
      .set(auth)
      .send({ eventType: 'a.b', payload: {} })
      .expect(202);
    const delivery = await waitFor(async () => {
      const d = await api.prisma.delivery.findFirst({
        where: { endpointId: endpoint.id, status: 'FAILED' },
        include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
      });
      return d ?? undefined;
    });
    return delivery.attempts;
  }

  it('retries a DNS failure even if its message starts with "Blocked:"', async () => {
    policyError = new UnresolvableHostError('Blocked: lookalike DNS failure');
    const attempts = await deliverAndGetAttempts();
    expect(attempts).toHaveLength(4);
    for (const attempt of attempts) {
      expect(attempt.outcome).toBe('RETRYABLE_FAILURE');
    }
  });

  it('dead-letters a block immediately, whatever its message says', async () => {
    policyError = new BlockedUrlError('reworded without the usual prefix');
    const attempts = await deliverAndGetAttempts();
    expect(attempts).toEqual([
      expect.objectContaining({
        outcome: 'PERMANENT_FAILURE',
        error: 'Blocked: reworded without the usual prefix',
      }),
    ]);
  });
});
