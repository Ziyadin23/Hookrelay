import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { EndpointConcurrencyLimiter } from '../src/rate-limit/endpoint-concurrency-limiter.js';
import { flushTestRedis } from './helpers/test-redis.js';
import { TEST_ENV } from './test-env.js';
import { waitFor } from './helpers/wait-for.js';

/**
 * The per-endpoint concurrency limiter (two Lua scripts) against a real Redis.
 * The scripts read Redis's own clock, which a test can't fake, so expiry is
 * tested with leases of a few hundred ms and `waitFor`, never a fixed sleep.
 */
describe('Endpoint concurrency limiter (real Redis)', () => {
  let redis: Redis;
  let limiter: EndpointConcurrencyLimiter;

  beforeAll(async () => {
    await flushTestRedis();
    redis = new Redis(TEST_ENV.REDIS_URL);
    limiter = new EndpointConcurrencyLimiter(redis);
  });
  afterAll(async () => {
    await redis.quit();
    await flushTestRedis();
  });

  const keyOf = (endpointId: string) => `hookrelay:inflight:${endpointId}`;
  const LONG = 60_000; // a lease that won't expire during a test

  /** `count` acquires sent at the same moment; the leases that were granted. */
  const acquireAll = async (
    endpointId: string,
    count: number,
    limit: number,
    leaseMs = LONG,
  ) => {
    const answers = await Promise.all(
      Array.from({ length: count }, () =>
        limiter.tryAcquire(endpointId, limit, leaseMs),
      ),
    );
    return answers.filter((lease): lease is string => lease !== null);
  };

  it('grants leases up to the limit, then refuses', async () => {
    const endpointId = randomUUID();

    const first = await acquireAll(endpointId, 3, 3);
    const fourth = await limiter.tryAcquire(endpointId, 3, LONG);

    expect(first).toHaveLength(3);
    expect(new Set(first).size).toBe(3); // every lease is its own token
    expect(fourth).toBeNull();
  });

  it('is atomic: many callers at once never get more leases than the limit', async () => {
    const endpointId = randomUUID();

    const granted = await acquireAll(endpointId, 60, 5);

    expect(granted).toHaveLength(5);
    expect(await redis.zcard(keyOf(endpointId))).toBe(5);
  });

  it('takes nothing when it refuses', async () => {
    const endpointId = randomUUID();
    await acquireAll(endpointId, 2, 2);
    const before = await redis.zrange(keyOf(endpointId), 0, -1, 'WITHSCORES');

    const refused = await acquireAll(endpointId, 20, 2);

    expect(refused).toHaveLength(0);
    expect(await redis.zrange(keyOf(endpointId), 0, -1, 'WITHSCORES')).toEqual(
      before,
    );
  });

  it('frees a slot when its lease is released', async () => {
    const endpointId = randomUUID();
    const [first] = await acquireAll(endpointId, 2, 2);
    expect(await limiter.tryAcquire(endpointId, 2, LONG)).toBeNull();

    await limiter.release(endpointId, first);

    expect(await limiter.tryAcquire(endpointId, 2, LONG)).not.toBeNull();
    expect(await limiter.tryAcquire(endpointId, 2, LONG)).toBeNull();
  });

  it('frees the slot of a lease that was never released (a worker that crashed) once it expires', async () => {
    const endpointId = randomUUID();
    const SHORT = 300;
    // The sends hang or their worker died: nobody calls release.
    expect(await acquireAll(endpointId, 3, 2, SHORT)).toHaveLength(2);

    const lease = await waitFor(() => limiter.tryAcquire(endpointId, 2, LONG), {
      timeoutMs: 3000,
      intervalMs: 20,
    });

    expect(lease).toEqual(expect.any(String));
    // Both expired leases went, so there is room for a second one too.
    expect(await limiter.tryAcquire(endpointId, 2, LONG)).not.toBeNull();
    expect(await limiter.tryAcquire(endpointId, 2, LONG)).toBeNull();
  });

  it('counts only the leases still alive: one that expires frees one slot, not all', async () => {
    const endpointId = randomUUID();
    await limiter.tryAcquire(endpointId, 2, 300); // expires soon
    await limiter.tryAcquire(endpointId, 2, LONG); // doesn't
    expect(await limiter.tryAcquire(endpointId, 2, LONG)).toBeNull();

    await waitFor(() => limiter.tryAcquire(endpointId, 2, LONG), {
      timeoutMs: 3000,
      intervalMs: 20,
    });

    expect(await limiter.tryAcquire(endpointId, 2, LONG)).toBeNull();
  });

  describe('releasing a lease that is not held is harmless', () => {
    it('an unknown token changes nothing and frees no slot held by another lease', async () => {
      const endpointId = randomUUID();
      await acquireAll(endpointId, 2, 2);

      await expect(
        limiter.release(endpointId, randomUUID()),
      ).resolves.toBeUndefined();
      await expect(
        limiter.release(randomUUID(), randomUUID()), // an endpoint with no key
      ).resolves.toBeUndefined();

      expect(await redis.zcard(keyOf(endpointId))).toBe(2);
      expect(await limiter.tryAcquire(endpointId, 2, LONG)).toBeNull();
    });

    it('a lease that expired and was cleaned away can be released without effect, even twice', async () => {
      const endpointId = randomUUID();
      const [expired] = await acquireAll(endpointId, 1, 1, 100);
      // Expired, and cleaned by the next acquire, which takes the slot.
      const successor = await waitFor(
        () => limiter.tryAcquire(endpointId, 1, LONG),
        { timeoutMs: 3000, intervalMs: 20 },
      );

      await limiter.release(endpointId, expired);
      await limiter.release(endpointId, expired);

      // The late release didn't free the successor's slot.
      expect(await limiter.tryAcquire(endpointId, 1, LONG)).toBeNull();
      await limiter.release(endpointId, successor);
      expect(await limiter.tryAcquire(endpointId, 1, LONG)).not.toBeNull();
    });
  });

  it('keeps a separate set of slots per endpoint', async () => {
    const [a, b] = [randomUUID(), randomUUID()];

    expect(await acquireAll(a, 3, 2)).toHaveLength(2);
    expect(await limiter.tryAcquire(a, 2, LONG)).toBeNull();

    // b is untouched by a being full.
    expect(await acquireAll(b, 3, 2)).toHaveLength(2);
    expect(await redis.exists(keyOf(a), keyOf(b))).toBe(2);
  });

  it('applies the limit it is given on each call, so a changed setting takes effect at once', async () => {
    const endpointId = randomUUID();
    await acquireAll(endpointId, 2, 5);

    expect(await limiter.tryAcquire(endpointId, 2, LONG)).toBeNull();
    expect(await limiter.tryAcquire(endpointId, 3, LONG)).not.toBeNull();
  });

  describe('an idle endpoint leaves nothing behind', () => {
    it('the key goes away once the last lease is released', async () => {
      const endpointId = randomUUID();
      const leases = await acquireAll(endpointId, 2, 2);
      expect(await redis.exists(keyOf(endpointId))).toBe(1);

      for (const lease of leases) await limiter.release(endpointId, lease);

      expect(await redis.exists(keyOf(endpointId))).toBe(0);
    });

    it('the key expires by itself when its leases do, without another call', async () => {
      const endpointId = randomUUID();
      await acquireAll(endpointId, 2, 2, 300);
      expect(await redis.exists(keyOf(endpointId))).toBe(1);

      await waitFor(async () => (await redis.exists(keyOf(endpointId))) === 0, {
        timeoutMs: 3000,
        intervalMs: 20,
      });
    });

    it('the key lives as long as its longest lease, even when a shorter one is added later', async () => {
      const endpointId = randomUUID();
      await limiter.tryAcquire(endpointId, 5, LONG);
      // A shorter lease added later must not shorten the key's life: the key
      // expiring would silently free the long lease's slot.
      await limiter.tryAcquire(endpointId, 5, 100);

      expect(await redis.pttl(keyOf(endpointId))).toBeGreaterThan(LONG - 5_000);
    });
  });
});
