// A worktree gets its own port from .env.test, so two suites can run at once.
export const FAKE_TELEGRAM_PORT = Number(
  process.env.TEST_TELEGRAM_PORT ?? 47555,
);

/**
 * How long the ingestion limiter waits for Redis in the suites that expect it to
 * refuse. Production waits 100 ms and then lets the request through, and a busy
 * machine can take longer than that.
 */
export const PATIENT_LIMITER_DEADLINE_MS = 5_000;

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
  // A fixed key for tests only (32 bytes).
  SECRETS_ENCRYPTION_KEY: Buffer.from(
    'hookrelay-test-only-key-32-bytes',
  ).toString('base64'),
  // Short, so the "slow receiver" test doesn't take 10 seconds.
  DELIVERY_TIMEOUT_MS: '1000',
  WORKER_CONCURRENCY: '5',
  // Fast retries (4 attempts in total) so retry tests take milliseconds, not hours.
  RETRY_SCHEDULE: '50ms,100ms,150ms',
  ENDPOINT_DISABLE_THRESHOLD: '3',
  // Off, so suites that send many events aren't throttled. The ingestion
  // rate-limit suite sets its own limit.
  INGEST_RATE_LIMIT_PER_SECOND: '0',
  // The mock receiver listens on 127.0.0.1.
  ALLOW_PRIVATE_URLS: 'true',
  LOG_LEVEL: 'silent',
  // A fake Telegram Bot API (a MockReceiver) listens here in telegram tests.
  TELEGRAM_API_URL: `http://127.0.0.1:${FAKE_TELEGRAM_PORT}`,
};
