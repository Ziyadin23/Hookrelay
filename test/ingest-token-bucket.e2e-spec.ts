import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import type { EnvironmentVariables } from '../src/config/env.validation.js';
import { IngestRateLimiter } from '../src/rate-limit/ingest-rate-limiter.js';
import { flushTestRedis } from './helpers/test-redis.js';
import { PATIENT_LIMITER_DEADLINE_MS, TEST_ENV } from './test-env.js';
import { waitFor } from './helpers/wait-for.js';

/**
 * The ingestion token bucket (a Lua script) against a real Redis. The script
 * reads Redis's own clock, which a test can't fake, so some tests write the
 * bucket as it would have been at another moment instead of sleeping.
 */
describe('Ingestion token bucket (real Redis)', () => {
  let redis: Redis;

  beforeAll(async () => {
    await flushTestRedis();
    redis = new Redis(TEST_ENV.REDIS_URL);
  });
  afterAll(async () => {
    await redis.quit();
    await flushTestRedis();
  });

  // These tests are about the bucket, so they give Redis time to answer. What
  // the limiter does with a slow one is in ingest-rate-limiter.spec.ts.
  const limiterFor = (ratePerSecond: number) =>
    new IngestRateLimiter(
      redis,
      {
        get: () => ratePerSecond,
      } as unknown as ConfigService<EnvironmentVariables, true>,
      PATIENT_LIMITER_DEADLINE_MS,
    );

  const keyOf = (applicationId: string) => `hookrelay:ingest:${applicationId}`;

  /** Sets the bucket as it was: `tokens` left at `ts` (epoch ms, Redis's clock). */
  const setBucket = (applicationId: string, tokens: number, ts: number) =>
    redis.hset(
      keyOf(applicationId),
      'tokens',
      String(tokens),
      'ts',
      String(ts),
    );

  /**
   * The bucket as a backwards clock step leaves it: `tokens` left, stamped an
   * hour ahead of Redis's clock, and, since Redis keeps expiries as absolute
   * times, a key that lives an hour longer than the 2 s it was given.
   */
  const stepBack = async (applicationId: string, tokens: number) => {
    await setBucket(applicationId, tokens, Date.now() + 3_600_000);
    await redis.pexpire(keyOf(applicationId), 3_600_000);
  };

  /**
   * `count` takes at once; the answers in order. They go down one connection
   * together, so Redis runs them one after another with next to no time in
   * between. One by one, a busy machine would give the bucket time to refill.
   */
  const takes = (
    limiter: IngestRateLimiter,
    applicationId: string,
    count: number,
  ) =>
    Promise.all(
      Array.from({ length: count }, () => limiter.tryTake(applicationId)),
    );

  it('lets a new application send a burst of `rate` events at once, then refuses', async () => {
    const answers = await takes(limiterFor(3), randomUUID(), 4);

    expect(answers.slice(0, 3)).toEqual([0, 0, 0]);
    // An empty bucket makes a token in 1/3 s. The answer is in ms.
    expect(answers[3]).toBeGreaterThan(0);
    expect(answers[3]).toBeLessThanOrEqual(334);
  });

  it('refills at `rate` tokens per second', async () => {
    const limiter = limiterFor(2);
    const applicationId = randomUUID();
    // Empty 0.6 s ago (1.2 tokens by now) by Redis's clock, and sent together
    // with the takes, so that a slow Redis does not add to those 0.6 s.
    const emptied = redis.eval(
      `local t = redis.call('TIME')
       local now = t[1] * 1000 + math.floor(t[2] / 1000)
       redis.call('HSET', KEYS[1], 'tokens', 0, 'ts', now - 600)`,
      1,
      keyOf(applicationId),
    );

    const [first, second] = await takes(limiter, applicationId, 2);
    await emptied;

    expect(first).toBe(0);
    // 0.2 tokens left, so 0.8 more are needed: 400 ms at 2 per second.
    expect(second).toBeGreaterThan(300);
    expect(second).toBeLessThanOrEqual(400);
  });

  it('never holds more than one second of tokens, however long the application was idle', async () => {
    const limiter = limiterFor(3);
    const applicationId = randomUUID();
    await setBucket(applicationId, 0, Date.now() - 60_000); // empty a minute ago

    const answers = await takes(limiter, applicationId, 4);

    expect(answers.slice(0, 3)).toEqual([0, 0, 0]);
    expect(answers[3]).toBeGreaterThan(0);
  });

  describe('a refusal takes nothing (the bucket never goes into debt)', () => {
    // The rule: a refusal takes no token and writes nothing, except that it
    // sets a stamp in the future back to now. These are its two halves.

    it('changes nothing in Redis', async () => {
      // At 1 per second a quarter of a token (and the 0.1 refilled since the
      // stamp) is 650 ms short of one: longer than this test takes.
      const limiter = limiterFor(1);
      const applicationId = randomUUID();
      await setBucket(applicationId, 0.25, Date.now() - 100);
      const before = await redis.hgetall(keyOf(applicationId));

      const answers = await Promise.all(
        Array.from({ length: 100 }, () => limiter.tryTake(applicationId)),
      );

      for (const answer of answers) {
        expect(answer).toBeGreaterThan(0);
        expect(answer).toBeLessThanOrEqual(650);
      }
      expect(await redis.hgetall(keyOf(applicationId))).toEqual(before);
    });

    it('except that it sets a stamp in the future back to now, and nothing else', async () => {
      const limiter = limiterFor(1);
      const applicationId = randomUUID();
      const key = keyOf(applicationId);
      await stepBack(applicationId, 0.25);

      expect(await limiter.tryTake(applicationId)).toBeGreaterThan(0);
      const after = await redis.hgetall(key);

      // The stamp is the present again. No time is counted for the step, so the
      // tokens are as they were, and the key's expiry is left alone.
      expect(Math.abs(Number(after.ts) - Date.now())).toBeLessThan(5_000);
      expect(after.tokens).toBe('0.25');
      expect(await redis.pttl(key)).toBeGreaterThan(3_500_000);

      // From then on it is an ordinary refusal: more of them write nothing.
      await Promise.all(
        Array.from({ length: 100 }, () => limiter.tryTake(applicationId)),
      );
      expect(await redis.hgetall(key)).toEqual(after);
    });

    it('so hammering an empty bucket does not push the next token further away', async () => {
      const limiter = limiterFor(3);
      const applicationId = randomUUID();
      const emptying = await takes(limiter, applicationId, 4);
      expect(emptying[3]).toBeGreaterThan(0);

      // The delivery bucket would reserve a slot for each of these 300, which
      // here would be the next 100 seconds.
      await Promise.all(
        Array.from({ length: 300 }, () => limiter.tryTake(applicationId)),
      );

      const startedAt = Date.now();
      await waitFor(async () => (await limiter.tryTake(applicationId)) === 0, {
        timeoutMs: 3000,
      });
      // A token takes at most 334 ms to appear; the rest is polling slack.
      expect(Date.now() - startedAt).toBeLessThan(1000);
      // ...and it was one token: refusals did not store any.
      expect(await limiter.tryTake(applicationId)).toBeGreaterThan(0);
    });
  });

  it('is not thrown off by a clock that stepped backwards', async () => {
    const limiter = limiterFor(3);
    const applicationId = randomUUID();
    // Stamped an hour ahead of Redis's clock, as after a backwards clock step.
    await setBucket(applicationId, 0, Date.now() + 3_600_000);

    // The wait for one token at 3 per second, not an hour.
    expect(await limiter.tryTake(applicationId)).toBe(334);
  });

  it('recovers from a clock that stepped backwards: it admits requests again after a refill interval, not an hour', async () => {
    const limiter = limiterFor(3);
    const applicationId = randomUUID();
    await stepBack(applicationId, 0); // empty at the step, so it refuses

    expect(await limiter.tryTake(applicationId)).toBe(334);

    const startedAt = Date.now();
    await waitFor(async () => (await limiter.tryTake(applicationId)) === 0, {
      timeoutMs: 3000,
    });
    // A token takes at most 334 ms to appear; the rest is polling slack.
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it('keeps one bucket per application', async () => {
    const limiter = limiterFor(2);
    const [a, b] = [randomUUID(), randomUUID()];

    const refused = (await takes(limiter, a, 3)).map((wait) => wait > 0);
    expect(refused).toEqual([false, false, true]);
    expect(await limiter.tryTake(b)).toBe(0); // b has its own full bucket

    // Its own key prefix, so it can't collide with the delivery buckets
    // (hookrelay:ratelimit:<endpointId>).
    expect(await redis.exists(keyOf(a), keyOf(b))).toBe(2);
  });

  it('expires an idle bucket, so applications that went quiet leave no keys behind', async () => {
    const applicationId = randomUUID();
    await limiterFor(3).tryTake(applicationId);

    const ttlMs = await redis.pttl(keyOf(applicationId));
    expect(ttlMs).toBeGreaterThan(0);
    // Longer than the one second an empty bucket needs to refill, so a missing
    // key always means a full bucket.
    expect(ttlMs).toBeGreaterThan(1000);
    expect(ttlMs).toBeLessThanOrEqual(2000);
  });

  it('with the limit at 0 never touches Redis', async () => {
    const applicationId = randomUUID();

    expect(await takes(limiterFor(0), applicationId, 10)).toEqual(
      Array(10).fill(0),
    );
    expect(await redis.exists(keyOf(applicationId))).toBe(0);
  });
});
