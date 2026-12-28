import type { LookupAllOptions } from 'node:dns';
import { ConfigService } from '@nestjs/config';
import {
  FakeDnsServer,
  type DnsReply,
} from '../../test/helpers/fake-dns-server.js';
import { holdThreadPool } from '../../test/helpers/hold-thread-pool.js';
import type { EnvironmentVariables } from '../config/env.validation.js';
import { createDnsResolver, type Resolver } from './dns-resolver.js';
import { BLOCKED_ADDRESS_MESSAGE } from './guarded-lookup.js';
import { BlockedUrlError, UrlPolicy } from './url-policy.js';

const V4 = '93.184.215.14';
const V6 = '2606:2800:21f:cb07:6820:80da:af6b:8b2c';
/**
 * The deadline of the resolver the tests share. Short, because some need their
 * lookup to give up, but most need an answer, and a busy machine must have time
 * to get one.
 */
const DEADLINE_MS = 1000;

/** The first label says how the name behaves. */
function zone({ name, type }: { name: string; type: 'A' | 'AAAA' }): DnsReply {
  const [first] = name.split('.');
  if (first === 'both') return { a: [V4], aaaa: [V6] };
  if (first === 'v4only') return { a: [V4] };
  if (first === 'v6only') return { aaaa: [V6] };
  if (first === 'cname') {
    return { cname: 'edge_1.cdn.test', a: [V4], aaaa: [V6] };
  }
  if (first === 'no-addresses') return {};
  if (first === 'unknown') return 'nxdomain';
  if (first === 'broken') return 'servfail';
  if (first === 'refusing') return 'refused';
  if (first === 'aaaa-broken') return type === 'A' ? { a: [V4] } : 'servfail';
  if (first === 'no-a-aaaa-broken') return type === 'A' ? {} : 'servfail';
  if (first === 'aaaa-silent') return type === 'A' ? { a: [V4] } : 'silent';
  if (first === 'a-silent') return type === 'AAAA' ? { aaaa: [V6] } : 'silent';
  return 'silent';
}

describe('createDnsResolver', () => {
  let server: FakeDnsServer;
  let resolve: Resolver;

  beforeAll(async () => {
    server = await FakeDnsServer.start(zone);
    resolve = createDnsResolver({
      servers: [server.address],
      deadlineMs: DEADLINE_MS,
    });
  });
  beforeEach(() => {
    server.questions.length = 0;
  });
  afterAll(() => server.close());

  const lookup = (hostname: string, options: Partial<LookupAllOptions> = {}) =>
    resolve(hostname, { all: true, ...options });

  const ipv4 = { address: V4, family: 4 };
  const ipv6 = { address: V6, family: 6 };

  describe('answers', () => {
    it('gives the addresses of both families, IPv4 first, asking for them together', async () => {
      expect(await lookup('both.test')).toEqual([ipv4, ipv6]);
      expect(server.questions.map((q) => q.type).sort()).toEqual(['A', 'AAAA']);
    });

    it.each([
      ['an IPv4-only host', 'v4only.test', [ipv4]],
      ['an IPv6-only host', 'v6only.test', [ipv6]],
      [
        'a CNAME, even to a name with an underscore',
        'cname.test',
        [ipv4, ipv6],
      ],
    ])('handles %s', async (_, hostname, expected) => {
      expect(await lookup(hostname)).toEqual(expected);
    });

    it.each([
      ['fails', 'aaaa-broken.test', [ipv4]],
      ['never answers (AAAA)', 'aaaa-silent.test', [ipv4]],
      ['never answers (A)', 'a-silent.test', [ipv6]],
    ])(
      'uses the family that answered when the other one %s',
      async (_, hostname, expected) => {
        expect(await lookup(hostname)).toEqual(expected);
      },
    );

    it.each([
      [4, [ipv4], ['A']],
      [6, [ipv6], ['AAAA']],
      ['IPv4' as const, [ipv4], ['A']],
    ])(
      'asks only for family %s when the caller wants that one',
      async (family, expected, types) => {
        expect(await lookup('both.test', { family })).toEqual(expected);
        expect(server.questions.map((q) => q.type)).toEqual(types);
      },
    );
  });

  describe('when there is no address', () => {
    // What a delivery records is "<code>: Could not resolve host ...".
    it.each([
      ['a name that does not exist', 'unknown.test', 'ENOTFOUND'],
      ['a name with no addresses', 'no-addresses.test', 'ENODATA'],
      ['a name server that fails', 'broken.test', 'ESERVFAIL'],
      ['a name server that refuses the question', 'refusing.test', 'EREFUSED'],
      ['a name server that never answers', 'silent.test', 'ETIMEOUT'],
      // "No records of this type" says less than the other family's failure.
      [
        'a name with no A record whose AAAA fails',
        'no-a-aaaa-broken.test',
        'ESERVFAIL',
      ],
    ])('fails %s with a code', async (_, hostname, code) => {
      await expect(lookup(hostname)).rejects.toMatchObject({
        code,
        message: `Could not resolve host "${hostname}"`,
      });
    });

    // Nothing listens on port 1. c-ares says ECONNREFUSED, which in a
    // delivery's log would look like the receiver refusing the connection.
    it('does not blame a closed name server port on the receiver', async () => {
      const offline = createDnsResolver({ servers: ['127.0.0.1:1'] });

      await expect(offline('both.test', { all: true })).rejects.toMatchObject({
        code: 'ESERVFAIL',
      });
    });
  });

  // c-ares' own timeout and tries are per name server and grow on every try, so
  // with three of them they add up to many seconds.
  it('gives up after the deadline, however many name servers are silent', async () => {
    const silent = await Promise.all(
      [1, 2, 3].map(() => FakeDnsServer.start(() => 'silent')),
    );
    const stuck = createDnsResolver({
      servers: silent.map((s) => s.address),
      deadlineMs: 500,
    });

    try {
      // Timed with a monotonic clock, as timers are: Date.now() is another clock.
      const started = performance.now();
      await expect(stuck('both.test', { all: true })).rejects.toMatchObject({
        code: 'ETIMEOUT',
      });
      const took = performance.now() - started;

      // It did wait for the deadline. Roughly: a timer counts the event loop's
      // whole milliseconds, so by this clock it can fire a millisecond or two
      // early (498.7 ms in CI).
      expect(took).toBeGreaterThan(450);
      expect(took).toBeLessThan(1500);
    } finally {
      // Even after a failure: an open socket would keep Jest from exiting.
      await Promise.all(silent.map((s) => s.close()));
    }
  });

  // What makes a silent name server harmless (#125): nothing here waits for one
  // of libuv's 4 threads, so it works even when all of them are taken.
  it('needs no libuv thread', async () => {
    const release = holdThreadPool();
    try {
      expect(await lookup('both.test')).toEqual([ipv4, ipv6]);
      await expect(lookup('silent.test')).rejects.toMatchObject({
        code: 'ETIMEOUT',
      });
    } finally {
      await release();
    }
  });

  describe('localhost', () => {
    const loopback = [
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ];

    it.each(['localhost', 'LocalHost', 'localhost.', 'api.localhost'])(
      '%s is this machine, without asking the name server',
      async (hostname) => {
        expect(await lookup(hostname)).toEqual(loopback);
        expect(server.questions).toEqual([]);
      },
    );

    it('gives only the family the caller wants', async () => {
      expect(await lookup('localhost', { family: 6 })).toEqual([loopback[1]]);
    });

    it('is not a suffix of another name', async () => {
      await expect(lookup('notlocalhost')).rejects.toMatchObject({
        code: 'ETIMEOUT',
      });
    });

    // Refused as private at save time, not "could not resolve". (At send time:
    // see http-sender.spec.ts.)
    it.each(['http://localhost/hook', 'http://api.localhost:8080/hook'])(
      'makes the SSRF guard refuse %s as a private address',
      async (url) => {
        const config = { get: () => false } as unknown as ConfigService<
          EnvironmentVariables,
          true
        >;
        const error = await new UrlPolicy(config, resolve)
          .assertAllowed(url)
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(BlockedUrlError);
        expect(error).toMatchObject({ message: BLOCKED_ADDRESS_MESSAGE });
      },
    );
  });
});
