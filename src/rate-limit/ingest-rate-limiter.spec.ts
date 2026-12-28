import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { EnvironmentVariables } from '../config/env.validation.js';
import {
  DEFAULT_INGEST_LIMITER_DEADLINE_MS,
  IngestRateLimiter,
} from './ingest-rate-limiter.js';

/**
 * What the limiter does when Redis fails or is slow. The Redis client is the
 * boundary, so it is faked here; the token bucket itself is tested against a
 * real Redis (test/ingest-token-bucket.e2e-spec.ts).
 */
describe('IngestRateLimiter when Redis misbehaves', () => {
  let warn: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    jest.useFakeTimers();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    jest.useRealTimers();
  });

  const limiterWith = (
    redisEval: () => Promise<unknown>,
    ratePerSecond = 100,
  ) =>
    new IngestRateLimiter(
      { eval: redisEval } as unknown as Redis,
      {
        get: () => ratePerSecond,
      } as unknown as ConfigService<EnvironmentVariables, true>,
      DEFAULT_INGEST_LIMITER_DEADLINE_MS, // what production uses
    );

  it("returns Redis's answer, and leaves no timer behind", async () => {
    const limiter = limiterWith(() => Promise.resolve(250));

    expect(await limiter.tryTake('app')).toBe(250);
    expect(jest.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('lets the request through when Redis fails, and says so', async () => {
    const limiter = limiterWith(() =>
      Promise.reject(new Error('Connection is closed.')),
    );

    expect(await limiter.tryTake('app')).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('lets the request through when Redis has not answered within 100 ms', async () => {
    const limiter = limiterWith(() => new Promise(() => {}));
    let wait: number | undefined;
    void limiter.tryTake('app').then((value) => {
      wait = value;
    });

    await jest.advanceTimersByTimeAsync(99);
    expect(wait).toBeUndefined(); // still waiting
    await jest.advanceTimersByTimeAsync(1);
    expect(wait).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('warns at most once per 10 seconds, however many requests fail', async () => {
    const limiter = limiterWith(() => Promise.reject(new Error('down')));

    for (let i = 0; i < 50; i++) await limiter.tryTake('app');
    expect(warn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(9_999);
    await limiter.tryTake('app');
    expect(warn).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);
    await limiter.tryTake('app');
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('does not ask Redis at all when the limit is 0', async () => {
    const redisEval = jest.fn(() => Promise.reject(new Error('unreachable')));
    const limiter = limiterWith(redisEval, 0);

    expect(await limiter.tryTake('app')).toBe(0);
    expect(redisEval).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
