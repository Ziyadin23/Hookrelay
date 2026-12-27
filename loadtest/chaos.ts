/**
 * Kills Hookrelay's parts at random while events keep coming, and checks that no
 * accepted event is lost. See docs/CHAOS_TEST.md.
 *
 *   npm run chaos                 # build, then run with a new seed
 *   npm run chaos -- --seed 42    # the same kills again
 *   node loadtest/chaos.ts --app <dir>   # run the build in <dir>/dist instead
 *
 * It needs docker or podman, and starts and removes everything it uses.
 * Exit code: 0 nothing lost, 1 lost or unfinished, 2 the run itself failed.
 */
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Client } from 'pg';
import {
  compare,
  isRefused,
  PARTS,
  planKills,
  type Kill,
  type Part,
  type Received,
} from './chaos-logic.ts';
import { createStack, type Killable, type Stack } from './chaos-stack.ts';

const LOAD_SECONDS = 60;
const EVENTS_PER_SECOND = 100;
/**
 * How long the receiver takes to answer, as a real one would. So a worker that
 * is killed has requests under way: sent, but not yet recorded.
 */
const ANSWER_AFTER_MS = 50;
/**
 * The longest the run waits after the load. A delivery that lost its job is
 * queued again by the reconciler once it is 60 s overdue, at the next tick
 * (every 30 s). BullMQ takes a job back from a killed worker within about 60 s.
 */
const WAIT_LIMIT_MS = 180_000;

/** Settings of the run that differ from the defaults. */
const SETTINGS = {
  // The receiver is on 127.0.0.1.
  ALLOW_PRIVATE_URLS: 'true',
  // All events come from one application: the limit of 100 a second would
  // answer 429 to the ones that are sent again.
  INGEST_RATE_LIMIT_PER_SECOND: '0',
  // All events go to one endpoint. At the default of 5 the run would mostly
  // wait for this limit; this is one slot for every job of both workers.
  WORKER_CONCURRENCY: '10',
  ENDPOINT_MAX_CONCURRENCY: '20',
  // Short waits, so a retry doesn't outlast the run. The receiver refuses an
  // event once at most, so five attempts are far more than a delivery needs.
  RETRY_SCHEDULE: '1s,2s,4s,8s',
  // Nothing should be dead-lettered. If something is, the endpoint must stay
  // enabled: a disabled one gets no new deliveries, and later events would
  // look lost.
  ENDPOINT_DISABLE_THRESHOLD: '1000',
};

interface Sent {
  id: string;
  tries: number;
  /** Answered 200: an earlier try had already stored the event. */
  replayed: boolean;
}

/** An answer that trying again can't fix: a bug here or in the API. */
class WrongAnswer extends Error {}

/**
 * Sends one event until the API accepts it, as a careful client does. A request
 * can fail after the event was stored, so every try has the same
 * Idempotency-Key: a later one is answered 200 with the stored event.
 */
async function send(
  apiUrls: string[],
  apiKey: string,
  n: number,
): Promise<Sent> {
  const giveUpAt = Date.now() + 60_000;
  for (let tries = 1; ; tries++) {
    const api = apiUrls[(n + tries) % apiUrls.length]; // the other one next time
    try {
      const response = await fetch(`${api}/v1/events`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          'idempotency-key': `chaos-${n}`,
        },
        body: JSON.stringify({ eventType: 'chaos.event', payload: { n } }),
        signal: AbortSignal.timeout(5000),
      });
      if (response.status === 200 || response.status === 202) {
        const { id } = (await response.json()) as { id: string };
        return { id, tries, replayed: response.status === 200 };
      }
      if (response.status < 500) {
        throw new WrongAnswer(`event ${n}: HTTP ${response.status}`);
      }
      await response.body?.cancel();
    } catch (error) {
      if (error instanceof WrongAnswer) throw error;
      // The connection failed, or no answer came in time.
    }
    if (Date.now() > giveUpAt) {
      throw new Error(`event ${n} was not accepted within 60 s`);
    }
    await sleep(Math.min(100 * tries, 1000));
  }
}

/** Starts a new event every 10 ms, however the earlier ones are doing. */
async function produce(
  apiUrls: string[],
  apiKey: string,
  started: number,
): Promise<Sent[]> {
  const sending: Promise<Sent>[] = [];
  for (let n = 0; n < LOAD_SECONDS * EVENTS_PER_SECOND; n++) {
    const due = started + (n * 1000) / EVENTS_PER_SECOND;
    await sleep(Math.max(0, due - Date.now()));
    const sent = send(apiUrls, apiKey, n);
    sent.catch(() => {}); // Promise.all below reports it
    sending.push(sent);
  }
  return Promise.all(sending);
}

async function killAsPlanned(
  kills: Kill[],
  parts: Record<Part, Killable>,
  started: number,
): Promise<void> {
  const at = () => ((Date.now() - started) / 1000).toFixed(1);
  for (const { atMs, part, downMs } of kills) {
    // At least a second after the part before is back, when a restart was slow.
    await sleep(Math.max(1000, started + atMs - Date.now()));
    const killedAt = at();
    await parts[part].kill();
    await sleep(downMs);
    await parts[part].start();
    console.log(
      `${killedAt.padStart(6)} s  killed ${part}, started again at ${at()} s`,
    );
  }
}

/**
 * A customer's endpoint. It notes what it accepts (answers 200), and answers 503
 * to the first try of some events, so that retries are part of the run.
 */
async function startReceiver(seed: number) {
  const received = new Map<string, Received>();
  const refused = new Set<string>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const { id, timestamp, data } = JSON.parse(
        Buffer.concat(chunks).toString(),
      ) as { id: string; timestamp: string; data: { n: number } };
      const refuse = isRefused(seed, data.n) && !refused.has(id);
      if (refuse) {
        refused.add(id);
      } else {
        const earlier = received.get(id);
        if (earlier) {
          earlier.times++;
        } else {
          const afterMs = Date.now() - Date.parse(timestamp);
          received.set(id, { times: 1, afterMs });
        }
      }
      setTimeout(
        () => res.writeHead(refuse ? 503 : 200).end(),
        ANSWER_AFTER_MS,
      );
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    received,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function post<T>(url: string, key: string, body: object): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`POST ${url}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

/** A new application with one endpoint, at the receiver. */
async function createApplication(stack: Stack, receiverUrl: string) {
  const [api] = stack.apiUrls;
  const { apiKey } = await post<{ apiKey: string }>(
    `${api}/v1/applications`,
    stack.adminKey,
    { name: 'chaos' },
  );
  await post(`${api}/v1/endpoints`, apiKey, { url: receiverUrl });
  return apiKey;
}

/** Waits until no delivery is PENDING, and returns how many seconds it took. */
async function waitForDeliveries(db: Client): Promise<number> {
  const started = Date.now();
  let lastReport = started;
  for (;;) {
    const { rows } = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM deliveries WHERE status = 'PENDING'",
    );
    const waited = Date.now() - started;
    if (rows[0].n === 0 || waited > WAIT_LIMIT_MS) return waited / 1000;
    if (Date.now() - lastReport > 15_000) {
      console.log(`  ${rows[0].n} deliveries still pending`);
      lastReport = Date.now();
    }
    await sleep(500);
  }
}

/**
 * What the kills really hit, counted in the workers' logs: deliveries whose job
 * was lost and that the reconciler queued again, and jobs that BullMQ took back
 * from a dead worker. Only shown, never checked.
 */
function recoveries(logFiles: string[]) {
  let requeued = 0;
  let stalled = 0;
  for (const file of logFiles) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.includes('job stalled;')) stalled++;
      if (line.includes('"msg":"re-enqueued lost deliveries"')) {
        requeued += Number(/"count":(\d+)/.exec(line)?.[1] ?? 0);
      }
    }
  }
  return { requeued, stalled };
}

/** Loads the system, kills its parts, waits, and reports. True: all is well. */
async function runChaos(
  seed: number,
  stack: Stack,
  receiver: Awaited<ReturnType<typeof startReceiver>>,
): Promise<boolean> {
  await stack.start();
  const apiKey = await createApplication(stack, receiver.url);
  const kills = planKills(seed, LOAD_SECONDS * 1000);

  console.log(
    `sending ${EVENTS_PER_SECOND} events/s for ${LOAD_SECONDS} s, ${kills.length} kills`,
  );
  const started = Date.now();
  const [sent] = await Promise.all([
    produce(stack.apiUrls, apiKey, started),
    killAsPlanned(kills, stack.parts, started),
  ]);
  console.log(
    `all ${sent.length} events accepted; waiting for the deliveries to finish`,
  );

  const db = new Client({ connectionString: stack.databaseUrl });
  db.on('error', () => {}); // a query would report it
  await db.connect();
  const waited = await waitForDeliveries(db);
  const stored = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM events',
  );
  const unfinished = await db.query<{ status: string; n: number }>(
    "SELECT status, count(*)::int AS n FROM deliveries WHERE status <> 'SUCCEEDED' GROUP BY status",
  );

  const accepted = new Set(sent.map((s) => s.id));
  const result = compare(accepted, receiver.received);
  const notSucceeded = unfinished.rows.reduce((sum, row) => sum + row.n, 0);
  // Every request had a key of its own and was tried until it got an answer, so
  // the database has to hold exactly one event for each of them.
  const passed =
    result.lost.length === 0 &&
    notSucceeded === 0 &&
    stored.rows[0].n === sent.length;

  const counts = PARTS.map(
    (part) => `${part} x${kills.filter((k) => k.part === part).length}`,
  );
  const retried = sent.filter((s) => s.tries > 1).length;
  const replayed = sent.filter((s) => s.replayed).length;
  const { requeued, stalled } = recoveries(stack.workerLogs);
  const row = (name: string, value: string | number) =>
    console.log(`${name.padEnd(30)}${String(value).padStart(6)}`);

  console.log(
    `\nseed ${seed}: ${LOAD_SECONDS} s of load, then ${waited.toFixed(0)} s of waiting`,
  );
  console.log(`killed: ${counts.join(', ')}`);
  console.log(
    `recovered: ${requeued} deliveries queued again by the reconciler, ${stalled} jobs taken back by BullMQ`,
  );
  if (stack.crashes().length > 0) {
    console.log(`exited without being killed: ${stack.crashes().join(', ')}`);
  }
  console.log(
    `requests: ${retried} had to be sent again, ${replayed} of them had already stored their event\n`,
  );
  row('accepted', accepted.size);
  row('stored', stored.rows[0].n);
  row('delivered', result.delivered);
  row('lost', result.lost.length);
  row('not SUCCEEDED', notSucceeded);
  row('delivered more than once', result.moreThanOnce);
  row(
    'longest accepted -> delivered',
    `${(result.longestMs / 1000).toFixed(1)} s`,
  );

  if (!passed) {
    const examples = await db.query(
      `SELECT d.event_id, d.id, d.status, d.attempt_count, d.next_attempt_at::text, d.last_error
       FROM deliveries d
       WHERE d.status <> 'SUCCEEDED' OR d.event_id = ANY($1) LIMIT 5`,
      [result.lost],
    );
    console.log('\nfor example:', examples.rows);
  }
  await db.end();
  console.log(passed ? '\nPASS' : '\nFAIL');
  return passed;
}

const { values } = parseArgs({
  options: { seed: { type: 'string' }, app: { type: 'string' } },
});
const seed = Number(values.seed ?? randomInt(1_000_000));
if (!Number.isSafeInteger(seed)) throw new Error('--seed is a whole number');
const appDir = resolve(values.app ?? join(import.meta.dirname, '..'));
if (!existsSync(join(appDir, 'dist/main.js'))) {
  throw new Error(`no build in ${appDir}: run npm run build`);
}

const workDir = mkdtempSync(join(tmpdir(), 'hookrelay-chaos-'));
console.log(`seed ${seed}, logs of every process in ${workDir}`);
const stack = await createStack({ appDir, workDir, settings: SETTINGS });
const receiver = await startReceiver(seed);

let cleaning: Promise<void> | undefined;
const cleanUp = () =>
  (cleaning ??= stack.remove().then(() => receiver.close()));
const cleanUpAndExit = (code: number) =>
  void cleanUp().finally(() => process.exit(code));
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const) {
  process.on(signal, () => {
    // npm passes the signal on, so it can arrive twice.
    if (!cleaning) {
      console.log(`\n${signal}: removing the processes and containers`);
    }
    cleanUpAndExit(code);
  });
}
process.on('uncaughtException', (error) => {
  console.error(error);
  cleanUpAndExit(2);
});

try {
  process.exitCode = (await runChaos(seed, stack, receiver)) ? 0 : 1;
} catch (error) {
  // A signal also interrupts a command that is running: that is not news.
  if (!cleaning) console.error(error);
  process.exitCode = 2;
} finally {
  await cleanUp();
  if (process.exitCode === 0) rmSync(workDir, { recursive: true });
}
