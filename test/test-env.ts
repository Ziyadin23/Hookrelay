/**
 * Environment for integration tests. Defaults point at the local compose stack's
 * separate `hookrelay_test` database; CI overrides them with its own services.
 */
export const TEST_ENV = {
  NODE_ENV: 'test',
  DATABASE_URL:
    process.env.TEST_DATABASE_URL ??
    'postgresql://hookrelay:hookrelay@localhost:5432/hookrelay_test',
  REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1',
  ADMIN_API_KEY: 'test-admin-key-0123456789abcdef0123456789',
  // Short, so the "slow receiver" test doesn't take 10 seconds.
  DELIVERY_TIMEOUT_MS: '1000',
  WORKER_CONCURRENCY: '5',
};
