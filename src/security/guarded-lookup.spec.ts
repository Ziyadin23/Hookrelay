import type { LookupAddress, LookupOptions } from 'node:dns';
import { isIP } from 'node:net';
import type { Resolver } from './dns-resolver.js';
import {
  BLOCKED_ADDRESS_CODE,
  BlockedAddressError,
  createGuardedLookup,
  findBlockedAddressError,
} from './guarded-lookup.js';

const PUBLIC_V4 = '93.184.215.14';
const PUBLIC_V6 = '2606:2800:21f:cb07:6820:80da:af6b:8b2c';

const address = (ip: string): LookupAddress => ({
  address: ip,
  family: isIP(ip),
});

/** A resolver that answers `ips` and records every question it was asked. */
function dnsAnswering(...ips: string[]) {
  const questions: { hostname: string; options: LookupOptions }[] = [];
  const resolve: Resolver = async (hostname, options) => {
    questions.push({ hostname, options });
    return ips.map(address);
  };
  return { resolve, questions };
}

/** Calls the lookup like net.connect does, and returns what it called back with. */
function lookUp(
  lookup: ReturnType<typeof createGuardedLookup>,
  hostname: string,
  options: LookupOptions,
): Promise<unknown[]> {
  return new Promise((resolve) => {
    lookup(hostname, options, (...args: unknown[]) => resolve(args));
  });
}

describe('createGuardedLookup', () => {
  describe('answers', () => {
    it('gives a caller that asked for all addresses (autoSelectFamily) every checked address', async () => {
      const dns = dnsAnswering(PUBLIC_V4, PUBLIC_V6);
      const lookup = createGuardedLookup(dns.resolve);
      expect(await lookUp(lookup, 'hooks.example.com', { all: true })).toEqual([
        null,
        [address(PUBLIC_V4), address(PUBLIC_V6)],
      ]);
    });

    it('gives a caller that asked for one address the first one, with its family', async () => {
      const dns = dnsAnswering(PUBLIC_V6, PUBLIC_V4);
      const lookup = createGuardedLookup(dns.resolve);
      expect(await lookUp(lookup, 'hooks.example.com', {})).toEqual([
        null,
        PUBLIC_V6,
        6,
      ]);
      expect(await lookUp(lookup, 'hooks.example.com', { all: false })).toEqual(
        [null, PUBLIC_V6, 6],
      );
    });

    it.each([{ all: true }, { all: false }, {}])(
      'asks the resolver once, and for all addresses, when the caller asked %j',
      async (options) => {
        const dns = dnsAnswering(PUBLIC_V4);
        await lookUp(
          createGuardedLookup(dns.resolve),
          'a.example.com',
          options,
        );
        expect(dns.questions).toEqual([
          { hostname: 'a.example.com', options: { all: true } },
        ]);
      },
    );

    it("passes the caller's family and hints on to the resolver", async () => {
      const dns = dnsAnswering(PUBLIC_V4);
      await lookUp(createGuardedLookup(dns.resolve), 'a.example.com', {
        family: 4,
        hints: 32,
        all: false,
      });
      expect(dns.questions[0].options).toEqual({
        family: 4,
        hints: 32,
        all: true,
      });
    });
  });

  describe('refuses', () => {
    it.each([
      '127.0.0.1',
      '10.1.2.3',
      '169.254.169.254', // cloud metadata
      '::1',
      '::ffff:192.168.0.1',
      '64:ff9b::a9fe:a9fe', // NAT64 to 169.254.169.254
    ])('a name that resolves to %s', async (ip) => {
      const lookup = createGuardedLookup(dnsAnswering(ip).resolve);
      for (const options of [{ all: true }, {}]) {
        const [error, ...rest] = await lookUp(
          lookup,
          'evil.example.com',
          options,
        );
        expect(error).toBeInstanceOf(BlockedAddressError);
        expect(error).toMatchObject({
          message: `URL resolves to a private or reserved address (${ip})`,
          address: ip,
        });
        expect(rest).toEqual([]); // like dns.lookup, an error comes alone
      }
    });

    it('a name when ANY of its addresses is private, whichever the caller would have used', async () => {
      const lookup = createGuardedLookup(
        dnsAnswering(PUBLIC_V4, '169.254.169.254', PUBLIC_V6).resolve,
      );
      for (const options of [{ all: true }, {}]) {
        const [error] = await lookUp(lookup, 'mixed.example.com', options);
        expect(error).toMatchObject({ address: '169.254.169.254' });
      }
    });

    it('with an error whose code marks it as a block, so callers need not read its message', async () => {
      const lookup = createGuardedLookup(dnsAnswering('127.0.0.1').resolve);
      const [error] = await lookUp(lookup, 'evil.example.com', { all: true });
      // The literal is part of the contract: it is what the delivery code looks for.
      expect((error as { code?: string }).code).toBe(
        'HOOKRELAY_BLOCKED_ADDRESS',
      );
      expect(findBlockedAddressError(error)).toBe(error);
    });

    it('by the rule it was given, when it was given one', async () => {
      const lookup = createGuardedLookup(
        dnsAnswering(PUBLIC_V4, '127.0.0.1').resolve,
        (ip) => ip === PUBLIC_V4,
      );
      const [error] = await lookUp(lookup, 'a.example.com', { all: true });
      expect(error).toMatchObject({ address: PUBLIC_V4 });
    });
  });

  describe('when the name does not resolve', () => {
    const notFound = Object.assign(new Error('getaddrinfo ENOTFOUND x.test'), {
      code: 'ENOTFOUND',
    });

    it('reports a plain DNS error, with the resolver error as its cause and its code', async () => {
      const lookup = createGuardedLookup(() => Promise.reject(notFound));
      const [error] = await lookUp(lookup, 'x.test', { all: true });
      expect(error).toMatchObject({
        code: 'ENOTFOUND',
        message: 'Could not resolve host "x.test"',
        cause: notFound,
      });
      expect(error).not.toBeInstanceOf(BlockedAddressError);
      expect(findBlockedAddressError(error)).toBeUndefined();
    });

    it('treats an empty answer as a DNS error too', async () => {
      const lookup = createGuardedLookup(dnsAnswering().resolve);
      const [error] = await lookUp(lookup, 'x.test', {});
      expect(error).toMatchObject({
        code: 'ENOTFOUND',
        message: 'Could not resolve host "x.test"',
      });
      expect(findBlockedAddressError(error)).toBeUndefined();
    });

    it('still answers through the callback if the resolver throws instead of rejecting', async () => {
      const lookup = createGuardedLookup(() => {
        throw new Error('boom');
      });
      const [error] = await lookUp(lookup, 'x.test', {});
      expect(error).toMatchObject({
        message: 'Could not resolve host "x.test"',
      });
    });

    it('does not mistake a DNS error that says "Blocked" for a block', async () => {
      const lookalike = Object.assign(new Error('Blocked: lookalike'), {
        code: 'ENOTFOUND',
      });
      const lookup = createGuardedLookup(() => Promise.reject(lookalike));
      const [error] = await lookUp(lookup, 'x.test', {});
      expect(findBlockedAddressError(error)).toBeUndefined();
    });
  });
});

describe('findBlockedAddressError', () => {
  it('finds a block by its code anywhere in the cause chain, as fetch wraps it', () => {
    const block = new BlockedAddressError('127.0.0.1');
    const fetchError = new TypeError('fetch failed', { cause: block });
    expect(findBlockedAddressError(fetchError)).toBe(block);
  });

  it('finds a block by its code alone, with any wording and from any realm', () => {
    const foreign = { code: BLOCKED_ADDRESS_CODE, message: 'reworded' };
    expect(findBlockedAddressError({ cause: foreign })).toBe(foreign);
  });

  it.each([
    ['an ordinary network error', { code: 'ECONNREFUSED', message: 'nope' }],
    [
      'a message that merely says so',
      new Error('Blocked: URL resolves to ...'),
    ],
    ['nothing', undefined],
    ['a string', 'HOOKRELAY_BLOCKED_ADDRESS'],
  ])('does not find one in %s', (_, error) => {
    expect(findBlockedAddressError(error)).toBeUndefined();
  });

  it('gives up on a cause chain that loops', () => {
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(findBlockedAddressError(loop)).toBeUndefined();
  });
});
