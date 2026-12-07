import { Redis } from 'ioredis';
import { TEST_ENV } from '../test-env.js';

/** Empties the test Redis database so no queued jobs leak between suites. */
export async function flushTestRedis(): Promise<void> {
  const redis = new Redis(TEST_ENV.REDIS_URL);
  try {
    await redis.flushdb();
  } finally {
    await redis.quit();
  }
}
