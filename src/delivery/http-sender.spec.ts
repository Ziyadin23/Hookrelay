import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from 'node:http';
import { isIP, type AddressInfo, type LookupFunction } from 'node:net';
import { Agent } from 'undici';
import { createDnsResolver, type Resolver } from '../security/dns-resolver.js';
import {
  BLOCKED_ADDRESS_CODE,
  createGuardedLookup,
} from '../security/guarded-lookup.js';
import {
  describeError,
  MAX_STORED_RESPONSE_BYTES,
  sendWebhook,
} from './http-sender.js';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

describe('sendWebhook', () => {
  let server: Server;
  let handler: Handler;
  let url: string;
  let received: { headers: IncomingMessage['headers']; body: string }[];
  let dispatcher: Agent;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        handler(req, res);
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
    dispatcher = new Agent({ allowH2: false });
  });

  beforeEach(() => {
    received = [];
  });

  afterAll(async () => {
    await dispatcher.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const send = (timeoutMs = 1000) =>
    sendWebhook({
      url,
      headers: { 'content-type': 'application/json', 'webhook-id': 'evt_1' },
      body: '{"hello":"world"}',
      timeoutMs,
      dispatcher,
    });

  it('POSTs the body and headers and records status, body and timing', async () => {
    handler = (_req, res) => res.writeHead(200).end('thanks');
    const result = await send();
    expect(result).toEqual({
      statusCode: 200,
      responseBody: 'thanks',
      responseTimeMs: expect.any(Number),
      error: null,
    });
    expect(received[0].body).toBe('{"hello":"world"}');
    expect(received[0].headers['webhook-id']).toBe('evt_1');
  });

  it('returns non-2xx responses as data, without throwing', async () => {
    handler = (_req, res) => res.writeHead(503).end('down for maintenance');
    expect(await send()).toMatchObject({
      statusCode: 503,
      responseBody: 'down for maintenance',
      error: null,
    });
  });

  it(`stores only the first ${MAX_STORED_RESPONSE_BYTES} bytes of a large response`, async () => {
    handler = (_req, res) => res.writeHead(200).end('x'.repeat(100_000));
    const result = await send();
    expect(result.responseBody).toHaveLength(MAX_STORED_RESPONSE_BYTES);
  });

  it('replaces NUL bytes, which Postgres text columns cannot store', async () => {
    handler = (_req, res) =>
      res.writeHead(200).end(Buffer.from([0x6f, 0x6b, 0x00, 0x00, 0x21]));
    const result = await send();
    expect(result.responseBody).toBe('ok\uFFFD\uFFFD!');
  });

  it('stores null for an empty response body', async () => {
    handler = (_req, res) => res.writeHead(204).end();
    expect((await send()).responseBody).toBeNull();
  });

  it('gives up after the timeout and says so', async () => {
    handler = (_req, res) => {
      setTimeout(() => res.writeHead(200).end(), 500);
    };
    const result = await send(100);
    expect(result).toMatchObject({
      statusCode: null,
      error: 'Timeout after 100ms',
    });
    expect(result.responseTimeMs).toBeGreaterThanOrEqual(90);
    expect(result.responseTimeMs).toBeLessThan(500);
  });

  it('reports a refused connection with its error code', async () => {
    // A port that was free a moment ago, so nothing is listening on it.
    // (Not port 1: fetch refuses "bad ports" like 1 and 25 before connecting.)
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));

    const result = await sendWebhook({
      url: `http://127.0.0.1:${port}/hook`,
      headers: {},
      body: '{}',
      timeoutMs: 1000,
      dispatcher,
    });
    expect(result.statusCode).toBeNull();
    expect(result.error).toMatch(/^ECONNREFUSED/);
  });

  it('names the error even when several addresses were tried (localhost = ::1 and 127.0.0.1)', () => {
    // What Node raises when every address of a name is refused, and what fetch
    // wraps as `cause`. Built by hand because inside Jest's sandbox undici
    // swaps Node's own AggregateError for a bare Error (its instanceof check
    // fails across realms); in a real process the shape below is what arrives.
    const refused = (address: string) =>
      Object.assign(new Error(`connect ECONNREFUSED ${address}:4000`), {
        code: 'ECONNREFUSED',
      });
    const aggregate = Object.assign(
      new AggregateError([refused('::1'), refused('127.0.0.1')]),
      { code: 'ECONNREFUSED' },
    );
    expect(
      describeError(new TypeError('fetch failed', { cause: aggregate }), 1000),
    ).toBe('ECONNREFUSED: connect ECONNREFUSED ::1:4000'); // not just "ECONNREFUSED:"
  });

  it('does not follow redirects', async () => {
    handler = (req, res) => {
      if (req.url === '/hook') {
        res.writeHead(302, { location: '/elsewhere' }).end();
      } else {
        res.writeHead(200).end();
      }
    };
    expect((await send()).statusCode).toBe(302);
    expect(received).toHaveLength(1);
  });
});

/**
 * What the worker sends through when private addresses are not allowed: an
 * Agent whose sockets resolve host names through the guarded lookup, and
 * nothing else resolves them.
 */
describe('sendWebhook through a guarded Agent', () => {
  let server: Server;
  let port: number;
  let hosts: (string | undefined)[]; // the Host header of each request that got through
  const agents: Agent[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      hosts.push(req.headers.host);
      res.writeHead(200).end('ok');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    port = (server.address() as AddressInfo).port;
  });
  beforeEach(() => {
    hosts = [];
  });
  afterAll(async () => {
    await Promise.all(agents.map((agent) => agent.close()));
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const resolveTo =
    (...ips: string[]): Resolver =>
    async () =>
      ips.map((address) => ({ address, family: isIP(address) }));

  /** An Agent whose sockets resolve names with `lookup` (and nothing else does). */
  function agentWith(
    lookup: LookupFunction,
    autoSelectFamily?: boolean,
  ): Agent {
    const agent = new Agent({
      allowH2: false,
      connect: { lookup, autoSelectFamily },
    });
    agents.push(agent);
    return agent;
  }

  const send = (name: string, dispatcher: Agent, scheme = 'http') =>
    sendWebhook({
      url: `${scheme}://${name}:${port}/hook`,
      headers: { 'content-type': 'application/json' },
      body: '{}',
      timeoutMs: 1000,
      dispatcher,
    });

  it.each([
    { shape: 'every address (autoSelectFamily)', autoSelectFamily: true },
    { shape: 'one address', autoSelectFamily: false },
  ])(
    'connects to the address the lookup returned, never resolving the name again: asked for $shape',
    async ({ autoSelectFamily }) => {
      const asked: string[] = [];
      const resolve: Resolver = async (hostname, options) => {
        asked.push(hostname);
        return resolveTo('127.0.0.1')(hostname, options);
      };
      // The rule is relaxed only so the pinned address can be this machine's
      // test server; everything else is the real guarded lookup.
      const guarded = createGuardedLookup(resolve, () => false);
      const shapesAsked: unknown[] = [];
      const dispatcher = agentWith((hostname, options, callback) => {
        shapesAsked.push(options.all);
        guarded(hostname, options, callback);
      }, autoSelectFamily);

      // `pinned.test` is a reserved name that resolves nowhere: if anything but
      // the lookup tried to resolve it, this send could not connect.
      const result = await send('pinned.test', dispatcher);

      expect(result).toMatchObject({ statusCode: 200, error: null });
      expect(hosts).toEqual([`pinned.test:${port}`]); // the Host header is still the name
      expect(asked).toEqual(['pinned.test']);
      // Both answer shapes went through a real socket, not just the unit tests.
      expect(shapesAsked).toEqual([autoSelectFamily ? true : undefined]);
    },
  );

  it('refuses a name that resolves to a private address: nothing is sent, and the result says blocked', async () => {
    const dispatcher = agentWith(createGuardedLookup(resolveTo('127.0.0.1')));

    const result = await send('evil.test', dispatcher);

    expect(result).toEqual({
      statusCode: null,
      responseTimeMs: expect.any(Number),
      responseBody: null,
      error: 'Blocked: URL resolves to a private or reserved address',
      blocked: true,
      blockedAddress: '127.0.0.1', // for the worker's log, never stored
    });
    expect(hosts).toEqual([]);
  });

  it('refuses a private address for https too: TLS sockets resolve through the same lookup', async () => {
    const dispatcher = agentWith(createGuardedLookup(resolveTo('10.0.0.5')));

    const result = await send('evil.test', dispatcher, 'https');

    expect(result).toMatchObject({
      statusCode: null,
      error: 'Blocked: URL resolves to a private or reserved address',
      blocked: true,
      blockedAddress: '10.0.0.5',
    });
    expect(hosts).toEqual([]);
  });

  it.each(['localhost', 'api.localhost'])(
    'refuses %s with the real resolver, as a private address',
    async (host) => {
      const dispatcher = agentWith(createGuardedLookup(createDnsResolver()));

      const result = await send(host, dispatcher);

      expect(result).toMatchObject({
        statusCode: null,
        error: 'Blocked: URL resolves to a private or reserved address',
        blockedAddress: expect.stringMatching(/^(127\.0\.0\.1|::1)$/),
        blocked: true,
      });
      expect(hosts).toEqual([]);
    },
  );

  it('knows a block by its code, whatever its wording', async () => {
    const reworded = Object.assign(
      new Error('reworded without the usual prefix'),
      {
        code: BLOCKED_ADDRESS_CODE,
      },
    );
    const dispatcher = agentWith((_hostname, _options, callback) =>
      callback(reworded, []),
    );

    expect(await send('any.test', dispatcher)).toMatchObject({
      statusCode: null,
      error: 'Blocked: reworded without the usual prefix',
      blocked: true,
    });
  });

  it('does not take a DNS failure for a block, even if its text says "Blocked:"', async () => {
    const lookalike = Object.assign(
      new Error('Blocked: lookalike DNS failure'),
      {
        code: 'ENOTFOUND',
      },
    );
    const dispatcher = agentWith(
      createGuardedLookup(() => Promise.reject(lookalike)),
    );

    const result = await send('nowhere.test', dispatcher);

    expect(result).toEqual({
      statusCode: null,
      responseTimeMs: expect.any(Number),
      responseBody: null,
      error: 'ENOTFOUND: Could not resolve host "nowhere.test"',
    });
    expect(result.blocked).toBeUndefined();
  });
});

describe('sendWebhook with a URL that cannot be sent to', () => {
  // The dispatcher is never used: nothing is sent, so a bad one proves it.
  const neverUsed = {
    dispatch: () => {
      throw new Error('should not connect');
    },
  } as unknown as Agent;

  it.each([
    'http://foo.0x1/hook',
    'http://[fe80::1%25eth0]/hook',
    'http://a\u200d.example/hook',
    'http://127.0.0.1:25/hook',
    'https://example.com:6000/hook',
  ])('answers invalidUrl, without sending, for %s', async (url) => {
    const result = await sendWebhook({
      url,
      headers: {},
      body: '{}',
      timeoutMs: 1000,
      dispatcher: neverUsed,
    });

    expect(result).toMatchObject({ statusCode: null, invalidUrl: true });
    expect(result.error).toMatch(/cannot be parsed|not allowed/);
  });
});
