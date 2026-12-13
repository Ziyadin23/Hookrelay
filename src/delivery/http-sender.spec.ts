import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent } from 'undici';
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
