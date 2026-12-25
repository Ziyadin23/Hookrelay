/** How many deliveries of each status. */
export interface Counts {
  succeeded: number;
  failed: number;
  pending: number;
  /** A part of `pending`: those that have failed at least once. */
  retrying: number;
}

/** The deliveries created from `start` up to the start of the next bucket. */
export interface Bucket extends Counts {
  start: Date;
}

export interface StatsWindow {
  from: Date;
  to: Date;
  bucketMinutes: number;
}

/** Each divides a day, so buckets start at round UTC times (10:15, 12:00, ...). */
const BUCKET_MINUTES = [5, 15, 30, 60, 120, 180, 360];
/** More bars than this don't fit a small chart. */
const MAX_BUCKETS = 36;

/** The smallest bucket that keeps a chart of `hours` (1 to 168) at 36 bars at most. */
export function bucketMinutesFor(hours: number): number {
  // 360 minutes gives 28 buckets for 168 hours, so one is always found.
  return BUCKET_MINUTES.find((size) => (hours * 60) / size <= MAX_BUCKETS)!;
}

/**
 * The time the statistics cover: from the start of the bucket that contains
 * `now - hours` up to `now`. So every bucket is whole except the last one.
 */
export function statsWindow(now: Date, hours: number): StatsWindow {
  const bucketMinutes = bucketMinutesFor(hours);
  const bucketMs = bucketMinutes * 60_000;
  const earliest = now.getTime() - hours * 3_600_000;
  // Epoch milliseconds count from a UTC midnight, so rounding them down lands on
  // a round UTC time, whatever time zone the server is in.
  const from = new Date(Math.floor(earliest / bucketMs) * bucketMs);
  return { from, to: now, bucketMinutes };
}

/**
 * Every bucket of the window, oldest first. The database only returns buckets
 * that have deliveries, and a chart that leaves the empty ones out would lie.
 */
export function fillBuckets(
  { from, to, bucketMinutes }: StatsWindow,
  counted: Bucket[],
): Bucket[] {
  const byStart = new Map(counted.map((b) => [b.start.getTime(), b]));
  const buckets: Bucket[] = [];
  const step = bucketMinutes * 60_000;
  for (let t = from.getTime(); t <= to.getTime(); t += step) {
    buckets.push(
      byStart.get(t) ?? {
        start: new Date(t),
        succeeded: 0,
        failed: 0,
        pending: 0,
        retrying: 0,
      },
    );
  }
  return buckets;
}

export function sumCounts(buckets: Counts[]): Counts {
  const total = { succeeded: 0, failed: 0, pending: 0, retrying: 0 };
  for (const bucket of buckets) {
    total.succeeded += bucket.succeeded;
    total.failed += bucket.failed;
    total.pending += bucket.pending;
    total.retrying += bucket.retrying;
  }
  return total;
}
