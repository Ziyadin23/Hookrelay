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

/**
 * How long a job waits before it checks again, after finding its endpoint at
 * the concurrency limit (ENDPOINT_MAX_CONCURRENCY). A uniformly random delay
 * between a quarter of the delivery timeout and the whole timeout.
 *
 * - The ceiling is the timeout because that is the longest a slot can be held:
 *   a send ends by then, and its lease expires a few seconds after. Waiting
 *   longer than that can't find the endpoint any freer.
 * - The floor keeps it from spinning. A saturated endpoint with a big backlog
 *   has thousands of jobs waiting, and each check costs a Postgres read and a
 *   Redis call. Unlike the full jitter of retries (0 up to the delay, see
 *   ADR 0004), a delay near zero would make a job re-check at once, so the
 *   window starts at a quarter timeout: at most four checks per timeout per
 *   job, however many are waiting.
 * - The randomness spreads the waiting jobs across the window instead of
 *   waking them together, so they don't all race for the same free slot.
 *
 * The cost is up to a timeout of extra latency for a job whose endpoint freed
 * up early. That only happens to an endpoint that is already saturated, and
 * it is the price of not holding a worker slot while waiting.
 */
export function busyRetryDelayMs(
  timeoutMs: number,
  random: () => number = Math.random,
): number {
  const floor = timeoutMs / 4;
  return Math.floor(floor + random() * (timeoutMs - floor));
}

/** The first pause after a send that could not be recorded; each further refusal doubles it. */
export const RECORD_RETRY_BASE_MS = 5_000;
/** The longest pause (before jitter): a long outage then costs one extra send per ten minutes. */
export const RECORD_RETRY_MAX_MS = 600_000;

/**
 * How long a job waits before sending again, after its request went out but
 * Postgres refused the record of it. `failures` counts the refusals so far,
 * this one included (1, 2, 3, ...).
 *
 * The send already happened, so running the job again sends again, and that is
 * all this pause is for: it paces the duplicates. It starts short, because most
 * refusals clear in seconds (a deadlock victim, a pool timeout), and doubles up
 * to a cap, because one that doesn't (a database that has stopped taking
 * writes) would otherwise cost the receiver a duplicate every few seconds until
 * it ends.
 *
 * A job whose endpoint secret can't be decrypted waits by the same rule
 * (`failures` then counts those tries): it too is a fault of ours that a person
 * has to fix.
 *
 * Between half the ceiling and all of it, not the full jitter of the retry
 * schedule (ADR 0004): a pause near zero would send again at once, which is
 * what this exists to prevent. The randomness still spreads out the jobs that
 * failed in the same outage, so they don't all send again together.
 */
export function recordRetryDelayMs(
  failures: number,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(
    RECORD_RETRY_BASE_MS * 2 ** (failures - 1),
    RECORD_RETRY_MAX_MS,
  );
  return Math.floor(ceiling / 2 + random() * (ceiling / 2));
}

/** Total attempts the schedule allows: the immediate one plus one per delay. */
export function maxAttempts(schedule: readonly number[]): number {
  return schedule.length + 1;
}
