import { PrismaService } from '../src/prisma/prisma.service.js';
import { configWith } from './helpers/config-override.js';

/**
 * DATABASE_POOL_SIZE is the most connections one process holds open. Postgres is
 * asked how many different backends really served 15 queries that all ran at
 * once, so this checks the pool that exists, not the number that was passed.
 */
describe('The database connection pool', () => {
  const backendsUsedByConcurrentQueries = async (
    poolSize: string,
    role: 'api' | 'worker',
  ) => {
    const prisma = new PrismaService(
      configWith({
        DATABASE_POOL_SIZE: poolSize,
        WORKER_CONCURRENCY: '12',
      }) as never,
      role,
    );
    await prisma.$connect();
    try {
      // Each query holds its connection for 300 ms, so fifteen of them at once use
      // as many connections as the pool allows.
      const pids = await Promise.all(
        Array.from({ length: 15 }, async () => {
          const [{ pid }] = await prisma.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM pg_sleep(0.3)`;
          return pid;
        }),
      );
      return new Set(pids).size;
    } finally {
      await prisma.$disconnect();
    }
  };

  it('holds at most DATABASE_POOL_SIZE connections', async () => {
    expect(await backendsUsedByConcurrentQueries('3', 'api')).toBe(3);
  });

  it('opens more when it is allowed to', async () => {
    expect(await backendsUsedByConcurrentQueries('6', 'api')).toBe(6);
  });

  it('sizes the worker’s pool from WORKER_CONCURRENCY (12 here) when it is 0, automatic', async () => {
    expect(await backendsUsedByConcurrentQueries('0', 'worker')).toBe(12);
  });

  it('keeps 10 for the API when it is 0, whatever WORKER_CONCURRENCY says', async () => {
    expect(await backendsUsedByConcurrentQueries('0', 'api')).toBe(10);
  });
});
