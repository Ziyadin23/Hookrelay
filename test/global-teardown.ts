import { Redis } from 'ioredis';

/**
 * Runs after the integration suite, only in a worktree with its own .env.test
 * (jest.config.js), and empties that worktree's Redis db. BullMQ's `:meta` keys
 * would otherwise stay, and scripts/setup-worktree.ts only hands out empty dbs:
 * the db would stay taken after the worktree is removed.
 */
export default async function globalTeardown(): Promise<void> {
  const url = process.env.TEST_REDIS_URL;
  if (!url) return; // no URL would mean db 0, the dev db
  const redis = new Redis(url);
  await redis.flushdb();
  await redis.quit();
}
