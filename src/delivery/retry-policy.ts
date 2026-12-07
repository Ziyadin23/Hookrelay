const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const;
const DURATION = /^(\d+)(ms|s|m|h)$/;

/** "5s" -> 5000, "30m" -> 1800000. Throws on anything else. */
export function parseDuration(text: string): number {
  const match = DURATION.exec(text.trim());
  if (!match)
    throw new Error(`Invalid duration "${text}" (use e.g. 500ms, 5s, 30m, 2h)`);
  return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
}

/**
 * "5s,5m,30m,2h,5h,10h" -> delays (ms) to wait AFTER attempts 1, 2, 3, ...
 * The first attempt is always immediate, so this schedule means 7 attempts in total.
 */
export function parseRetrySchedule(text: string): number[] {
  return text.split(',').map(parseDuration);
}

/**
 * How long to wait before the next attempt after `failedAttempt` failed, or null
 * if that was the last one.
 *
 * Full jitter: a random delay between 0 and the scheduled delay. When an endpoint
 * comes back after an outage, thousands of retries don't all hit it in the same
 * second (the "thundering herd"); they are spread over the whole window. The
 * cost: the average wait is half the scheduled one.
 */
export function nextRetryDelayMs(
  failedAttempt: number,
  schedule: readonly number[],
  random: () => number = Math.random,
): number | null {
  const scheduled = schedule[failedAttempt - 1];
  if (scheduled === undefined) return null;
  return Math.floor(random() * scheduled);
}

/** Total attempts the schedule allows: the immediate one plus one per delay. */
export function maxAttempts(schedule: readonly number[]): number {
  return schedule.length + 1;
}
