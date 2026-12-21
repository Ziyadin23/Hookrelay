import {
  busyRetryDelayMs,
  maxAttempts,
  nextRetryDelayMs,
  parseDuration,
  parseRetrySchedule,
  recordRetryDelayMs,
} from './retry-policy.js';

describe('parseDuration', () => {
  it.each([
    ['250ms', 250],
    ['5s', 5_000],
    ['5m', 300_000],
    ['2h', 7_200_000],
    [' 10h ', 36_000_000],
  ])('%p -> %i ms', (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each(['', '5', 's', '1.5s', '-1s', '5d', '5 s'])('rejects %p', (text) => {
    expect(() => parseDuration(text)).toThrow('Invalid duration');
  });
});

describe('parseRetrySchedule', () => {
  it('parses the default schedule into the delays after attempts 1..6', () => {
    expect(parseRetrySchedule('5s,5m,30m,2h,5h,10h')).toEqual([
      5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000,
    ]);
  });

  it('means 7 attempts in total: one immediate plus one per delay', () => {
    expect(maxAttempts(parseRetrySchedule('5s,5m,30m,2h,5h,10h'))).toBe(7);
  });
});

describe('nextRetryDelayMs (full jitter)', () => {
  const schedule = [5_000, 300_000, 1_800_000];

  it('uses the delay for the attempt that just failed, scaled by the random factor', () => {
    expect(nextRetryDelayMs(1, schedule, () => 0.5)).toBe(2_500);
    expect(nextRetryDelayMs(2, schedule, () => 0.5)).toBe(150_000);
    expect(nextRetryDelayMs(3, schedule, () => 0.1)).toBe(180_000);
  });

  it('ranges from 0 up to (not including) the scheduled delay', () => {
    expect(nextRetryDelayMs(1, schedule, () => 0)).toBe(0);
    expect(nextRetryDelayMs(1, schedule, () => 0.999999)).toBe(4_999);
  });

  it('returns null after the last attempt: time to dead-letter', () => {
    expect(nextRetryDelayMs(4, schedule)).toBeNull();
  });

  it('spreads retries out instead of firing them together', () => {
    const delays = Array.from({ length: 1000 }, () =>
      nextRetryDelayMs(2, schedule)!,
    );
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...delays)).toBeLessThan(300_000);
    // 1000 uniform samples: the average sits near half the scheduled delay.
    const mean = delays.reduce((a, b) => a + b, 0) / delays.length;
    expect(mean).toBeGreaterThan(120_000);
    expect(mean).toBeLessThan(180_000);
    // ...and they don't cluster: every tenth of the window gets some.
    const buckets = new Set(delays.map((d) => Math.floor(d / 30_000)));
    expect(buckets.size).toBe(10);
  });
});

describe('busyRetryDelayMs (an endpoint at its concurrency limit)', () => {
  it('waits between a quarter of the delivery timeout and the whole timeout', () => {
    expect(busyRetryDelayMs(10_000, () => 0)).toBe(2_500);
    expect(busyRetryDelayMs(10_000, () => 0.5)).toBe(6_250);
    expect(busyRetryDelayMs(10_000, () => 0.999999)).toBe(9_999);
  });

  it('never re-checks sooner than a quarter timeout, even for the shortest allowed timeout', () => {
    // DELIVERY_TIMEOUT_MS is at least 100, so a waiting job is never told to come
    // back in a few milliseconds: that would be a busy loop against Redis.
    expect(busyRetryDelayMs(100, () => 0)).toBe(25);
    for (const timeoutMs of [100, 1_000, 10_000, 60_000]) {
      const delays = Array.from({ length: 2_000 }, () =>
        busyRetryDelayMs(timeoutMs),
      );
      expect(Math.min(...delays)).toBeGreaterThanOrEqual(timeoutMs / 4);
      expect(Math.max(...delays)).toBeLessThanOrEqual(timeoutMs);
    }
  });

  it('returns whole milliseconds', () => {
    expect(Number.isInteger(busyRetryDelayMs(1_001, () => 0.123456))).toBe(
      true,
    );
  });

  it('spreads waiting jobs out instead of waking them together', () => {
    const delays = Array.from({ length: 2_000 }, () =>
      busyRetryDelayMs(10_000),
    );
    // Uniform over [2500, 10000): the average sits near the middle, 6250.
    const mean = delays.reduce((a, b) => a + b, 0) / delays.length;
    expect(mean).toBeGreaterThan(5_800);
    expect(mean).toBeLessThan(6_700);
    // ...and every tenth of the window gets some.
    const buckets = new Set(delays.map((d) => Math.floor((d - 2_500) / 750)));
    expect(buckets.size).toBe(10);
  });
});

describe('recordRetryDelayMs (a request went out, but Postgres refused the record)', () => {
  it('starts at 5s and doubles with every failure, up to 10 minutes', () => {
    // random() -> 1 would be the longest pause; just under it is the most we ever wait.
    const longest = (failures: number) =>
      recordRetryDelayMs(failures, () => 0.999999);
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map(longest)).toEqual([
      4_999, 9_999, 19_999, 39_999, 79_999, 159_999, 319_999, 599_999, 599_999,
    ]);
  });

  it('waits between half of the ceiling and all of it', () => {
    expect(recordRetryDelayMs(1, () => 0)).toBe(2_500);
    expect(recordRetryDelayMs(1, () => 0.5)).toBe(3_750);
    expect(recordRetryDelayMs(3, () => 0)).toBe(10_000);
  });

  it('stays at the cap however long Postgres keeps refusing', () => {
    for (const failures of [8, 50, 5_000]) {
      expect(recordRetryDelayMs(failures, () => 0)).toBe(300_000);
      expect(recordRetryDelayMs(failures, () => 0.999999)).toBe(599_999);
    }
  });

  it('never sends again at once, so a refused record is not a busy loop', () => {
    const delays = Array.from({ length: 2_000 }, () => recordRetryDelayMs(1));
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(2_500);
    expect(Math.max(...delays)).toBeLessThan(5_000);
  });

  it('returns whole milliseconds', () => {
    expect(Number.isInteger(recordRetryDelayMs(2, () => 0.123456))).toBe(true);
  });
});
