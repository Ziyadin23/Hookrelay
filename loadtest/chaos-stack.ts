/**
 * What a chaos run (chaos.ts) starts, kills and removes: its own Postgres and
 * Redis containers and the four Hookrelay processes. It touches nothing else: it
 * kills processes through the handles it got when it started them, and
 * containers by a name that has its own process ID in it.
 */
import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess,
} from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from 'pg';
import type { Part } from './chaos-logic.ts';

const run = promisify(execFile);
const REPO = join(import.meta.dirname, '..');

/** docker (CI) if it answers, else podman (some machines have only that). */
const TOOL =
  spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0
    ? 'docker'
    : 'podman';

/** A part of the system that can be killed and started again. */
export interface Killable {
  start(): Promise<void>;
  /** Without warning: SIGKILL, so nothing gets to finish or to say goodbye. */
  kill(): Promise<void>;
}

export interface Stack {
  apiUrls: string[];
  adminKey: string;
  databaseUrl: string;
  workerLogs: string[];
  parts: Record<Part, Killable>;
  /** Starts everything, and returns when both APIs are ready. */
  start(): Promise<void>;
  /** Kills every process and removes both containers. */
  remove(): Promise<void>;
  /** The processes that exited without being killed, and how often. */
  crashes(): string[];
}

/** Container commands run one at a time, so a removal can't overtake a start. */
let lastCommand: Promise<unknown> = Promise.resolve();
function container(...args: string[]): Promise<unknown> {
  const next = lastCommand.then(() => run(TOOL, args));
  lastCommand = next.catch(() => {});
  return next;
}

/** Waits until `check` returns true. It may throw while the thing is not up yet. */
async function waitUntil(what: string, check: () => Promise<boolean>) {
  const giveUpAt = Date.now() + 60_000;
  while (!(await check().catch(() => false))) {
    if (Date.now() > giveUpAt) throw new Error(`${what} did not come up`);
    await sleep(200);
  }
}

/** A port that nothing listens on right now. */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

export async function createStack(options: {
  /** Where the built code (dist/) is. */
  appDir: string;
  /** For the process logs. */
  workDir: string;
  /** Settings of the API and the worker, on top of what the stack needs. */
  settings: Record<string, string>;
}): Promise<Stack> {
  const [pgPort, redisPort, ...apiPorts] = await Promise.all([
    freePort(),
    freePort(),
    freePort(),
    freePort(),
  ]);
  const databaseUrl = `postgresql://hookrelay:hookrelay@127.0.0.1:${pgPort}/hookrelay`;
  const adminKey = randomBytes(32).toString('base64url');
  const env = {
    PATH: process.env.PATH,
    TMPDIR: options.workDir, // where the worker puts its heartbeat file
    NODE_ENV: 'production',
    DATABASE_URL: databaseUrl,
    REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    ADMIN_API_KEY: adminKey,
    SECRETS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    ...options.settings,
  };
  let stopping = false;
  const crashed: Record<string, number> = {};

  const saveLog = (name: string, out: { stdout: string; stderr: string }) =>
    writeFileSync(
      join(options.workDir, `${name}.log`),
      out.stdout + out.stderr,
    );

  // The durability settings of docker-compose.yml: Postgres as it comes (fsync
  // and synchronous_commit on), Redis with an append-only file.
  const containerPart = (name: string, runArgs: string[]) => {
    const fullName = `hookrelay-chaos-${process.pid}-${name}`;
    let created = false;
    return {
      async start(): Promise<void> {
        if (stopping) return;
        if (!created) {
          created = true;
          await container('run', '--detach', '--name', fullName, ...runArgs);
          return;
        }
        // Right after a kill, podman can still hold the port for a moment.
        for (let tries = 1; ; tries++) {
          try {
            await container('start', fullName);
            return;
          } catch (error) {
            if (tries === 10) throw error;
            await sleep(300);
          }
        }
      },
      async kill(): Promise<void> {
        await container('kill', fullName);
        await container('wait', fullName);
      },
      async remove(): Promise<void> {
        if (!created) return;
        // Its log goes next to the others: it is what a failed run looks like
        // from inside.
        await container('logs', fullName)
          .then((out) =>
            saveLog(name, out as { stdout: string; stderr: string }),
          )
          .catch(() => {});
        await container('kill', fullName).catch(() => {}); // already dead
        await container('rm', '--force', '--volumes', fullName).catch(() => {});
      },
    };
  };

  const processPart = (name: string, script: string, port?: number) => {
    let child: ChildProcess | undefined;
    const start = async (): Promise<void> => {
      if (stopping) return;
      const log = openSync(join(options.workDir, `${name}.log`), 'a');
      const started = spawn(process.execPath, [script], {
        cwd: options.workDir, // no .env there to read
        env: port ? { ...env, PORT: String(port) } : env,
        stdio: ['ignore', log, log],
      });
      closeSync(log); // the child has its own copy
      child = started;
      // If it exits by itself, start it again, as a restart policy would.
      started.once('exit', () => {
        if (child !== started) return; // we killed it
        crashed[name] = (crashed[name] ?? 0) + 1;
        setTimeout(() => child === started && void start(), 1000);
      });
    };
    const kill = async (): Promise<void> => {
      const running = child;
      child = undefined; // tells the handler above that this is on purpose
      if (!running || running.exitCode !== null || running.signalCode !== null)
        return;
      running.kill('SIGKILL');
      await once(running, 'exit');
    };
    return { start, kill };
  };

  const postgres = containerPart('postgres', [
    '--publish',
    `127.0.0.1:${pgPort}:5432`,
    '--env',
    'POSTGRES_USER=hookrelay',
    '--env',
    'POSTGRES_PASSWORD=hookrelay',
    '--env',
    'POSTGRES_DB=hookrelay',
    'docker.io/library/postgres:17-alpine',
  ]);
  const redis = containerPart('redis', [
    '--publish',
    `127.0.0.1:${redisPort}:6379`,
    'docker.io/library/redis:7-alpine',
    'redis-server',
    '--appendonly',
    'yes',
  ]);
  const main = join(options.appDir, 'dist/main.js');
  const worker = join(options.appDir, 'dist/worker.js');
  const parts = {
    'api-1': processPart('api-1', main, apiPorts[0]),
    'api-2': processPart('api-2', main, apiPorts[1]),
    'worker-1': processPart('worker-1', worker),
    'worker-2': processPart('worker-2', worker),
    postgres,
    redis,
  };
  const apiUrls = apiPorts.map((port) => `http://127.0.0.1:${port}`);

  return {
    apiUrls,
    adminKey,
    databaseUrl,
    workerLogs: ['worker-1', 'worker-2'].map((n) =>
      join(options.workDir, `${n}.log`),
    ),
    parts,
    async start() {
      await Promise.all([postgres.start(), redis.start()]);
      await waitUntil('Postgres', async () => {
        const db = new Client({ connectionString: databaseUrl });
        await db.connect();
        await db.end();
        return true;
      });
      await run(join(REPO, 'node_modules/.bin/prisma'), ['migrate', 'deploy'], {
        cwd: REPO,
        env: { ...process.env, DATABASE_URL: databaseUrl },
      });
      await Promise.all(
        [
          parts['api-1'],
          parts['api-2'],
          parts['worker-1'],
          parts['worker-2'],
        ].map((part) => part.start()),
      );
      for (const url of apiUrls) {
        await waitUntil('The API', async () => {
          const response = await fetch(`${url}/health/ready`);
          return (
            ((await response.json()) as { status: string }).status === 'ok'
          );
        });
      }
    },
    async remove() {
      stopping = true;
      await Promise.all(
        [
          parts['api-1'],
          parts['api-2'],
          parts['worker-1'],
          parts['worker-2'],
        ].map((part) => part.kill()),
      );
      await postgres.remove();
      await redis.remove();
    },
    crashes: () => Object.entries(crashed).map(([name, n]) => `${name} x${n}`),
  };
}
