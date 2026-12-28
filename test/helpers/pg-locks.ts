import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { waitFor } from './wait-for.js';

/**
 * How many other connections of this database are blocked right now, waiting
 * for a lock (Postgres reports `wait_event_type = 'Lock'`).
 */
export async function countBlockedQueries(
  prisma: PrismaService,
): Promise<number> {
  const [{ blocked }] = await prisma.$queryRaw<{ blocked: bigint }[]>`
    SELECT count(*) AS blocked
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND pid <> pg_backend_pid()
      AND wait_event_type = 'Lock'`;
  return Number(blocked);
}

/**
 * Resolves once some other connection of this database is blocked waiting for a
 * row lock. Lets a test hold one transaction open, start a second statement,
 * KNOW it is stuck behind the first, and only then commit: a deterministic
 * interleaving instead of a sleep. `atLeast` waits until that many connections
 * are blocked (default 1).
 */
export async function waitForBlockedQuery(prisma: PrismaService, atLeast = 1) {
  await waitFor(async () => (await countBlockedQueries(prisma)) >= atLeast);
}

/** The client Prisma hands to an interactive transaction. */
type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/**
 * Runs `body` inside an interactive transaction that stays open until the
 * returned `commit()` is called. Resolves with `commit`, a `done` promise that
 * settles when the transaction has committed, and `tx`, the transaction's
 * client: a test can run more statements in it later, e.g. to ask for a lock
 * once another request is waiting behind the first one.
 */
export async function holdTransaction(
  prisma: PrismaService,
  body: (tx: Tx) => Promise<unknown>,
) {
  let commit!: () => void;
  const release = new Promise<void>((resolve) => (commit = resolve));
  let opened!: () => void;
  const ready = new Promise<void>((resolve) => (opened = resolve));
  let held!: Tx;
  const done = prisma.$transaction(
    async (tx) => {
      held = tx;
      await body(tx);
      opened();
      await release;
    },
    { timeout: 15_000 },
  );
  // If `body` throws, `done` rejects before `opened` runs: surface that.
  await Promise.race([ready, done]);
  return { commit, done, tx: held };
}
