import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { TestingModule } from '@nestjs/testing';
import type { LookupFunction } from 'node:net';
import { Agent } from 'undici';
import { WEBHOOK_AGENT } from '../src/delivery/webhook-agents.js';
import { DNS_RESOLVER } from '../src/security/dns-resolver.js';
import {
  BLOCKED_ADDRESS_CODE,
  createGuardedLookup,
} from '../src/security/guarded-lookup.js';
import { BlockedUrlError, UrlPolicy } from '../src/security/url-policy.js';
import { dnsNotFound, FakeDns } from './helpers/fake-dns.js';
import { UNSENDABLE_URLS } from './helpers/unsendable-urls.js';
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

  /** Written straight into the DB: as if it was saved before its DNS (or our rules) changed. */
  async function storeEndpoint(url: string) {
    const app = await api.prisma.application.findFirstOrThrow();
    return api.prisma.endpoint.create({
      data: { applicationId: app.id, url, secret: 'whsec_dGVzdA==' },
    });
  }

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
    expect(res.body.message).toBe(
      'URL resolves to a private or reserved address',
    );
  });

  // The tenant chooses the host name; the operator's DNS answers. Telling the
  // tenant what it answered would let them map internal names to addresses.
  it('does not tell the tenant which address a name resolved to, and logs it for the operator', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    dns.reset(['10.1.2.3']);

    const res = await api
      .http()
      .post('/v1/endpoints')
      .set(auth)
      .send({ url: 'https://vault.internal.corp.example/hook' })
      .expect(400);

    expect(res.body.message).toBe(
      'URL resolves to a private or reserved address',
    );
    expect(JSON.stringify(res.body)).not.toContain('10.1.2.3');
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ blockedAddress: '10.1.2.3' }),
      expect.any(String),
    );
    warn.mockRestore();
  });

  it.each(UNSENDABLE_URLS)(
    'answers 400, not 500, for %s (strict policy)',
    async (url, message) => {
      dns.reset(['93.184.215.14']); // a public name: only the URL itself is wrong
      const created = await api
        .http()
        .post('/v1/endpoints')
        .set(auth)
        .send({ url })
        .expect(400);
      expect(created.body.message).toMatch(message);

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
        .send({ url })
        .expect(400);
    },
  );

  // Saved before these checks existed: one attempt, then FAILED. It used to be
  // RETRYABLE for the whole schedule, and counted toward auto-disable.
  it.each([
    'http://example.com:25/hook',
    'http://foo.0x1/hook',
    'http://[fe80::1%25eth0]/hook',
  ])('dead-letters an already stored %s after one attempt', async (url) => {
    const endpoint = await storeEndpoint(url);
    await postEvent();

    const delivery = await waitFor(() => settledDelivery(endpoint.id));

    expect(delivery.status).toBe('FAILED');
    expect(delivery.attempts).toHaveLength(1);
    expect(delivery.attempts[0].outcome).toBe('PERMANENT_FAILURE');
    expect(delivery.attempts[0].statusCode).toBeNull();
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
      const info = jest.spyOn(Logger.prototype, 'log');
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
          error: 'Blocked: URL resolves to a private or reserved address',
        }),
      ]);
      // Nothing a tenant can read has the address: not the attempt, not lastError.
      expect(JSON.stringify(delivery)).not.toContain(shown);
      // The operator's log has it, with the delivery to look at.
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          deliveryId: delivery.id,
          endpointId: endpoint.id,
          blockedAddress: shown,
        }),
        'delivery attempt',
      );
      info.mockRestore();
    },
  );

  it('connects only to the address it checked: DNS rebinding cannot redirect a delivery', async () => {
    // The attacker's DNS answers "public" to the guard...
    dns.answer = ['192.0.2.1']; // TEST-NET-1: not on the block list, and never routable
    // ...while the name itself means this machine. `localhost` stands in for a
    // rebinding name's second answer: a sender that resolves the name again
    // (instead of connecting to the address the guard checked) lands on the receiver.
    const port = new URL(receiver.url).port;
    const endpoint = await storeEndpoint(`http://localhost:${port}/hook`);

    await postEvent();
    const delivery = await waitFor(() => settledDelivery(endpoint.id), {
      timeoutMs: 15_000,
    });

    expect(receiver.requests).toHaveLength(0);
    // 192.0.2.1 is public, so nothing is blocked: it is just unreachable, and
    // retried like any other network failure.
    expect(delivery.status).toBe('FAILED');
    expect(delivery.attempts).toHaveLength(4);
    for (const attempt of delivery.attempts) {
      expect(attempt).toMatchObject({
        outcome: 'RETRYABLE_FAILURE',
        statusCode: null,
        error: expect.not.stringMatching(/^Blocked/),
      });
    }
    // The name was resolved once per attempt, and by nobody else.
    expect(dns.asked).toEqual(Array(4).fill('localhost'));
  });
});

/**
 * The outcome follows the kind of refusal, not the words in its message: a DNS
 * failure whose text happens to start with "Blocked:" is still retryable, and a
 * block with any wording is still permanent, whether the URL policy or the
 * connection refused it.
 */
describe('SSRF guard outcome does not depend on message text', () => {
  let api: TestContext;
  let worker: TestingModule;
  let auth: { Authorization: string };
  const dns = new FakeDns();
  /** What the URL policy's check of an IP literal throws, if a test sets it. */
  let policyRefusal: Error | undefined;
  /** What the agent's connections fail with, if a test sets it. Else: the real guarded lookup. */
  let connectionRefusal: Error | undefined;

  beforeAll(async () => {
    await flushTestRedis();
    const policy = strictUrlPolicy(dns.resolve);
    policy.assertIpLiteralAllowed = () => {
      if (policyRefusal) throw policyRefusal;
    };
    const guarded = createGuardedLookup(dns.resolve);
    const lookup: LookupFunction = (hostname, options, callback) =>
      connectionRefusal
        ? callback(connectionRefusal, [])
        : guarded(hostname, options, callback);
    api = await createTestApp((b) => strictWithDns(b, dns.resolve));
    worker = await createTestWorker((b) =>
      b
        .overrideProvider(DNS_RESOLVER)
        .useValue(dns.resolve)
        .overrideProvider(UrlPolicy)
        .useValue(policy)
        .overrideProvider(WEBHOOK_AGENT)
        .useValue(new Agent({ allowH2: false, connect: { lookup } })),
    );
  });
  beforeEach(async () => {
    await resetDatabase(api.prisma, worker);
    policyRefusal = connectionRefusal = undefined;
    dns.reset();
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
    dns.answer = Object.assign(new Error('Blocked: lookalike DNS failure'), {
      code: 'ENOTFOUND',
    });
    const attempts = await deliverAndGetAttempts();
    expect(attempts).toHaveLength(4);
    for (const attempt of attempts) {
      expect(attempt.outcome).toBe('RETRYABLE_FAILURE');
    }
  });

  it('dead-letters a refusal by the URL policy immediately, whatever its message says', async () => {
    policyRefusal = new BlockedUrlError('reworded without the usual prefix');
    const attempts = await deliverAndGetAttempts();
    expect(attempts).toEqual([
      expect.objectContaining({
        outcome: 'PERMANENT_FAILURE',
        error: 'Blocked: reworded without the usual prefix',
      }),
    ]);
  });

  it('dead-letters a refusal by the connection immediately, whatever its message says', async () => {
    connectionRefusal = Object.assign(
      new Error('reworded without the usual prefix'),
      { code: BLOCKED_ADDRESS_CODE },
    );
    const attempts = await deliverAndGetAttempts();
    expect(attempts).toEqual([
      expect.objectContaining({
        outcome: 'PERMANENT_FAILURE',
        error: 'Blocked: reworded without the usual prefix',
      }),
    ]);
  });
});
