/**
 * The `demo` service of docker-compose.demo.yml. It plays your application and
 * its receivers, so that the dashboard has something to show:
 *
 *   - it creates an application with three endpoints: a healthy receiver, a
 *     flaky one, and one that is down for the first two minutes;
 *   - it answers their webhooks, checking the signature as a receiver should;
 *   - it sends a made-up event every few seconds.
 *
 * Started again, it reuses what it made. Only built-in modules, so Node runs
 * this file as it is.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const APPLICATION = 'Hookrelay demo';
const TOLERANCE_SECONDS = 5 * 60;

export type Behaviour = 'healthy' | 'flaky' | 'outage';

/** One endpoint per behaviour, at the path of its name. */
const ENDPOINTS: { behaviour: Behaviour; eventTypes: string[] }[] = [
  { behaviour: 'healthy', eventTypes: [] }, // every type
  { behaviour: 'flaky', eventTypes: ['order.paid', 'order.shipped'] },
  { behaviour: 'outage', eventTypes: ['order.paid', 'invoice.created'] },
];

/** What the dashboard shows under each endpoint. */
function describeEndpoint(behaviour: Behaviour, outageMs: number): string {
  if (behaviour === 'healthy') return 'Healthy: accepts everything';
  if (behaviour === 'flaky') {
    return 'Flaky: refuses every second event twice, then accepts it';
  }
  const minutes = Math.ceil(outageMs / 60_000);
  return `Down for the first ${minutes} min, so it gets disabled. After that: enable it and replay`;
}

/**
 * What a receiver answers to a webhook with a good signature. 503 means "try
 * again later", so Hookrelay retries.
 */
export function createReceiver(
  behaviour: Behaviour,
  { outageUntil }: { outageUntil: number },
) {
  // flaky: how often an event is still to be refused. Removed once accepted,
  // so this stays small however long the demo runs.
  const refusalsLeft = new Map<string, number>();
  let events = 0;

  return (webhookId: string, now = Date.now()): 200 | 503 => {
    if (behaviour === 'healthy') return 200;
    if (behaviour === 'outage') return now < outageUntil ? 503 : 200;

    let left = refusalsLeft.get(webhookId);
    if (left === undefined) {
      events += 1;
      left = events % 2 === 0 ? 2 : 0; // every second new event
    }
    if (left > 0) {
      refusalsLeft.set(webhookId, left - 1);
      return 503;
    }
    refusalsLeft.delete(webhookId);
    return 200;
  };
}

/**
 * Is this request from Hookrelay, and recent? The same check as
 * scripts/demo-receiver.ts, which explains it.
 */
export function isSignedBy(
  secret: string,
  headers: IncomingHttpHeaders,
  body: string,
  now = Date.now(),
): boolean {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (
    typeof id !== 'string' ||
    typeof timestamp !== 'string' ||
    typeof signatures !== 'string'
  ) {
    return false;
  }
  const age = Math.abs(now / 1000 - Number(timestamp));
  if (!(age <= TOLERANCE_SECONDS)) return false; // also when it is not a number

  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key)
    .update(`${id}.${timestamp}.${body}`) // the raw body, as it arrived
    .digest();
  return signatures.split(' ').some((entry) => {
    const [version, signature = ''] = entry.split(',');
    const received = Buffer.from(signature, 'base64');
    return (
      version === 'v1' &&
      received.length === expected.length &&
      timingSafeEqual(received, expected)
    );
  });
}

/** The n-th event. All made up: no real names, companies or addresses. */
export function demoEvent(n: number) {
  const orderId = `demo_order_${1000 + Math.floor(n / 4)}`;
  const amountCents = 1999 + (n % 5) * 500;
  const events = [
    {
      eventType: 'order.paid',
      payload: { orderId, amountCents, currency: 'EUR' },
    },
    {
      eventType: 'order.shipped',
      payload: { orderId, trackingId: `demo_parcel_${n}` },
    },
    {
      eventType: 'invoice.created',
      payload: { invoiceId: `demo_invoice_${n}`, orderId, amountCents },
    },
    {
      eventType: 'user.signed_up',
      payload: { userId: `demo_user_${n}`, plan: 'free' },
    },
  ];
  return events[n % events.length];
}

export interface DemoOptions {
  apiUrl: string;
  adminKey: string;
  /** Where the application's API key is kept, for the dashboard to read. */
  keyFile: string;
  /** The receivers' port; 0 picks a free one. */
  port: number;
  /** How the worker reaches this process. Default: http://127.0.0.1:<port>. */
  receiverUrl?: string;
  intervalMs: number;
  /** How long the `outage` receiver is down. */
  outageMs: number;
}

export interface Demo {
  port: number;
  outageUntil: number;
  stop: () => Promise<void>;
}

/** Sets everything up and starts sending. Resolves once the first event is in. */
export async function startDemo(options: DemoOptions): Promise<Demo> {
  const { apiUrl, adminKey, keyFile, intervalMs, outageMs } = options;
  const outageUntil = Date.now() + outageMs;
  let ready = false;

  // The receivers answer from the start, "try again later" until their endpoint's
  // secret is known: after a restart, old retries may arrive before that.
  const secrets = new Map<string, string>();
  const receivers = new Map(
    ENDPOINTS.map(({ behaviour }) => [
      `/${behaviour}`,
      createReceiver(behaviour, { outageUntil }),
    ]),
  );
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = req.url ?? '';
      if (path === '/health') {
        res.writeHead(ready ? 200 : 503).end();
        return;
      }
      const answer = receivers.get(path);
      const secret = secrets.get(path);
      if (!answer || !secret) {
        res.writeHead(answer ? 503 : 404).end();
        return;
      }
      const body = Buffer.concat(chunks).toString('utf8');
      if (!isSignedBy(secret, req.headers, body)) {
        res.writeHead(401).end('bad signature');
        return;
      }
      res.writeHead(answer(String(req.headers['webhook-id']))).end();
    });
  });
  server.listen(options.port);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const receiverUrl = options.receiverUrl ?? `http://127.0.0.1:${port}`;
  const close = () => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };

  const call = async <T>(
    token: string,
    method: string,
    path: string,
    body?: object,
  ): Promise<T> => {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body && { 'content-type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const reason = await response.text();
      throw new Error(`${method} ${path}: ${response.status} ${reason}`);
    }
    return (await response.json()) as T;
  };

  /** Every row of a paginated list. */
  const list = async <T>(token: string, path: string): Promise<T[]> => {
    const rows: T[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: T[]; nextCursor: string | null } = await call(
        token,
        'GET',
        `${path}?limit=100${cursor ? `&cursor=${cursor}` : ''}`,
      );
      rows.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return rows;
  };

  /**
   * The demo application's API key: the saved one if it still works. A key is
   * shown only once, so if it is lost, the same application gets a new one.
   */
  const applicationKey = async (): Promise<string> => {
    const saved = readKey(keyFile);
    if (saved) {
      const response = await fetch(`${apiUrl}/v1/endpoints?limit=1`, {
        headers: { authorization: `Bearer ${saved}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return saved;
      if (response.status !== 401) {
        throw new Error(`checking the saved key: ${response.status}`);
      }
    }
    const applications = await list<{ id: string; name: string }>(
      adminKey,
      '/v1/applications',
    );
    const existing = applications.find((a) => a.name === APPLICATION);
    const { apiKey } = await call<{ apiKey: string }>(
      adminKey,
      'POST',
      existing
        ? `/v1/applications/${existing.id}/rotate-key`
        : '/v1/applications',
      existing ? undefined : { name: APPLICATION },
    );
    // Written aside and renamed, so the dashboard never reads half a key.
    writeFileSync(`${keyFile}.tmp`, apiKey, { mode: 0o600 });
    renameSync(`${keyFile}.tmp`, keyFile);
    return apiKey;
  };

  /** Creates the endpoints that are missing, and learns every secret. */
  const setUpEndpoints = async (key: string) => {
    const existing = await list<{ id: string; url: string }>(
      key,
      '/v1/endpoints',
    );
    for (const { behaviour, eventTypes } of ENDPOINTS) {
      const url = `${receiverUrl}/${behaviour}`;
      const { id } =
        existing.find((endpoint) => endpoint.url === url) ??
        (await call<{ id: string }>(key, 'POST', '/v1/endpoints', {
          url,
          eventTypes,
          description: describeEndpoint(behaviour, outageMs),
        }));
      const { secret } = await call<{ secret: string }>(
        key,
        'GET',
        `/v1/endpoints/${id}/secret`,
      );
      secrets.set(`/${behaviour}`, secret);
    }
  };

  let key: string;
  let sent = 0;
  const send = () => call(key, 'POST', '/v1/events', demoEvent(sent++));
  try {
    await waitForApi(apiUrl);
    key = await applicationKey();
    await setUpEndpoints(key);
    await send();
  } catch (error) {
    await close();
    throw error;
  }
  ready = true;

  const stopped = new AbortController();
  const sending = (async () => {
    for (;;) {
      await sleep(intervalMs, undefined, { signal: stopped.signal }).catch(
        () => {},
      );
      if (stopped.signal.aborted) return;
      // The API may be restarting: say so, and carry on.
      await send().catch((error: Error) =>
        console.error(`could not send an event: ${error.message}`),
      );
    }
  })();

  return {
    port,
    outageUntil,
    stop: async () => {
      stopped.abort();
      await sending;
      await close();
    },
  };
}

/** '' if there is no key file yet. */
function readKey(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

async function waitForApi(apiUrl: string): Promise<void> {
  for (;;) {
    try {
      const response = await fetch(`${apiUrl}/health/ready`, {
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await sleep(500);
  }
}

async function main(): Promise<void> {
  // Node as PID 1 ignores a signal nothing handles: `down` would wait 10 s.
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));

  const { env } = process;
  const demo = await startDemo({
    apiUrl: env.HOOKRELAY_API_URL ?? 'http://api:3000',
    adminKey: env.ADMIN_API_KEY ?? '',
    keyFile: env.DEMO_KEY_FILE ?? '/shared/api-key',
    port: 4000,
    receiverUrl: env.DEMO_RECEIVER_URL ?? 'http://demo:4000',
    intervalMs: 3000,
    outageMs: 2 * 60_000,
  });
  console.log(
    `Sending an event every 3 s. Open ${env.DASHBOARD_URL ?? 'http://localhost:3001'}`,
  );
  setTimeout(() => {
    console.log(
      'The outage receiver works again: enable its endpoint in the dashboard, then replay a failed delivery.',
    );
  }, demo.outageUntil - Date.now()).unref();
}

// Not when a test imports this file.
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
