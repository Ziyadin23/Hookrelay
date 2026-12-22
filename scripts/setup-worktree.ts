/**
 * Gives a git worktree its own test database, Redis db and fake-Telegram port, so
 * test runs in different worktrees don't wipe each other's data. It writes them
 * to .env.test, which jest.config.js loads.
 *
 *   npm run setup:worktree      # Orca runs this for new worktrees (orca.yaml)
 *
 * It needs the compose stack, and it only creates: nothing is dropped or flushed.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseEnv } from 'node:util';
import { Redis } from 'ioredis';
import { Client } from 'pg';

const POSTGRES_URL = 'postgresql://hookrelay:hookrelay@localhost:5432';
const REDIS_URL = 'redis://localhost:6379';
/** Redis has 16 dbs: 0 is dev, 1 the main checkout's tests, the rest are ours. */
const WORKTREE_REDIS_DBS = Array.from({ length: 14 }, (_, i) => i + 2);
/** The main checkout's fake Telegram port; a worktree adds its Redis db number. */
const TELEGRAM_PORT = 47555;
/** The Postgres advisory lock that setups take turns on. Any fixed number. */
const SETUP_LOCK = 47555;

/**
 * `hookrelay_test_<directory>` as a Postgres name: only a-z, 0-9 and _, at most
 * 63 bytes. A number is added if another worktree already has that name.
 */
export function databaseName(
  directory: string,
  taken: ReadonlySet<string> = new Set(),
): string {
  const full = `hookrelay_test_${directory.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;
  let name = full.slice(0, 63);
  for (let n = 2; taken.has(name); n++) {
    const suffix = `_${n}`;
    name = full.slice(0, 63 - suffix.length) + suffix;
  }
  return name;
}

export function pickRedisDb(taken: ReadonlySet<number>): number | undefined {
  return WORKTREE_REDIS_DBS.find((db) => !taken.has(db));
}

/** The database name or number in a postgres:// or redis:// URL. */
const urlPath = (url = '') =>
  URL.canParse(url) ? new URL(url).pathname.slice(1) : '';

/** What a worktree's .env.test points its tests at ('' and 0: nothing). */
export function claimOf(envFile: string) {
  const env = parseEnv(envFile);
  return {
    database: urlPath(env.TEST_DATABASE_URL),
    redisDb: Number(urlPath(env.TEST_REDIS_URL)),
  };
}

function git(...args: string[]): string[] {
  return execFileSync('git', args, { encoding: 'utf8' }).trim().split('\n');
}

function unreachable(service: string, error: unknown): Error {
  const { code, message } = error as NodeJS.ErrnoException;
  return new Error(
    `Could not connect to ${service} (${code || message}).\n` +
      'Start the compose stack (podman compose up -d, or docker compose up -d), ' +
      'then run: npm run setup:worktree',
  );
}

async function setUpWorktree(): Promise<void> {
  const [gitDir, commonDir, root] = git(
    'rev-parse',
    '--path-format=absolute',
    '--git-dir',
    '--git-common-dir',
    '--show-toplevel',
  );
  // The main checkout uses the repository's git dir itself; a worktree has its
  // own inside it.
  if (gitDir === commonDir) {
    console.log(
      'Main checkout: nothing to set up. Its tests use hookrelay_test, Redis db 1 and port 47555.',
    );
    return;
  }
  const envFile = join(root, '.env.test');
  if (existsSync(envFile)) {
    console.log(`Keeping ${envFile}. Delete it to set this worktree up again.`);
    return;
  }

  const postgres = new Client({
    connectionString: `${POSTGRES_URL}/postgres`,
    connectionTimeoutMillis: 5000,
  });
  // No reconnecting: a script should fail at once and say why.
  const redis = new Redis(REDIS_URL, {
    lazyConnect: true,
    retryStrategy: () => null,
  });
  let redisError: unknown;
  redis.on('error', (error) => (redisError = error));
  try {
    await postgres.connect().catch((error) => {
      throw unreachable('Postgres on localhost:5432', error);
    });
    await redis.connect().catch((error) => {
      throw unreachable('Redis on localhost:6379', redisError ?? error);
    });
    // Setups started at the same moment take turns from here, so they can't pick
    // the same Redis db. Postgres releases the lock when the connection closes,
    // even if this process is killed.
    await postgres.query('SELECT pg_advisory_lock($1)', [SETUP_LOCK]);

    // git lists every worktree of the repository, the main checkout included.
    const claims = git('worktree', 'list', '--porcelain')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => join(line.slice('worktree '.length), '.env.test'))
      .filter((file) => existsSync(file))
      .map((file) => claimOf(readFileSync(file, 'utf8')));

    // Taken: claimed by a worktree, or holding keys (someone may use it by hand).
    const takenDbs = new Set(claims.map((claim) => claim.redisDb));
    for (const db of WORKTREE_REDIS_DBS) {
      await redis.select(db);
      if ((await redis.dbsize()) > 0) takenDbs.add(db);
    }
    const redisDb = pickRedisDb(takenDbs);
    if (redisDb === undefined) {
      throw new Error(
        'No free Redis db: 2-15 are all claimed by a worktree or hold keys. ' +
          'Remove a worktree you are done with, or empty a db you know is unused.',
      );
    }

    const database = databaseName(
      basename(root),
      new Set(claims.map((claim) => claim.database)),
    );
    const found = await postgres.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [database],
    );
    // A name can't be a query parameter; databaseName() only lets a-z 0-9 _ in.
    if (!found.rowCount) await postgres.query(`CREATE DATABASE "${database}"`);

    // 'wx' never overwrites. Written while the lock is held, so the next setup
    // sees this claim.
    writeFileSync(
      envFile,
      `# Written by scripts/setup-worktree.ts. jest.config.js loads it.
TEST_DATABASE_URL=${POSTGRES_URL}/${database}
TEST_REDIS_URL=${REDIS_URL}/${redisDb}
TEST_TELEGRAM_PORT=${TELEGRAM_PORT + redisDb}
`,
      { flag: 'wx' },
    );
    console.log(
      `Tests in this worktree use database ${database}, Redis db ${redisDb} and port ${TELEGRAM_PORT + redisDb} (.env.test).`,
    );
  } finally {
    redis.disconnect();
    await postgres.end();
  }
}

// False when the unit tests import this file.
if (import.meta.main) {
  setUpWorktree().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
