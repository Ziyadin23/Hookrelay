import {
  maxAttempts,
  nextRetryDelayMs,
  parseDuration,
  parseRetrySchedule,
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
