import {
  bucketMinutesFor,
  fillBuckets,
  statsWindow,
  sumCounts,
} from './buckets.js';

const at = (text: string) => new Date(text);
const EVERY_HOUR = Array.from({ length: 168 }, (_, i) => i + 1);

describe('bucketMinutesFor', () => {
  it.each([
    [1, 5],
    [3, 5],
    [4, 15],
    [9, 15],
    [10, 30],
    [18, 30],
    [19, 60],
    [24, 60],
    [36, 60],
    [37, 120],
    [72, 120],
    [73, 180],
    [108, 180],
    [109, 360],
    [168, 360],
  ])('%i hours -> buckets of %i minutes', (hours, minutes) => {
    expect(bucketMinutesFor(hours)).toBe(minutes);
  });

  it('gives a chart between 12 and 36 bars for every number of hours', () => {
    for (const hours of EVERY_HOUR) {
      const bars = (hours * 60) / bucketMinutesFor(hours);
      expect(bars).toBeGreaterThanOrEqual(12);
      expect(bars).toBeLessThanOrEqual(36);
    }
  });

  it('only uses sizes that divide a day, so buckets start at round times', () => {
    for (const hours of EVERY_HOUR) {
      expect((24 * 60) % bucketMinutesFor(hours)).toBe(0);
    }
  });
});

describe('statsWindow', () => {
  it('starts at the start of the bucket that holds now minus the hours', () => {
    expect(statsWindow(at('2026-03-10T12:34:56.789Z'), 24)).toEqual({
      from: at('2026-03-09T12:00:00.000Z'),
      to: at('2026-03-10T12:34:56.789Z'),
      bucketMinutes: 60,
    });
  });

  it('rounds to round UTC times for the longer buckets too', () => {
    // 168 hours before 13:00 is 13:00, inside the bucket of 12:00 to 18:00.
    expect(statsWindow(at('2026-03-10T13:00:00.000Z'), 168).from).toEqual(
      at('2026-03-03T12:00:00.000Z'),
    );
  });

  it('keeps the start when now minus the hours is already on a border', () => {
    expect(statsWindow(at('2026-03-10T12:00:00.000Z'), 24).from).toEqual(
      at('2026-03-09T12:00:00.000Z'),
    );
  });

  it('covers at least the hours asked for, and less than a bucket more', () => {
    const now = at('2026-03-10T12:34:56.789Z');
    for (const hours of EVERY_HOUR) {
      const { from, bucketMinutes } = statsWindow(now, hours);
      const extraMs = now.getTime() - from.getTime() - hours * 3_600_000;
      expect(extraMs).toBeGreaterThanOrEqual(0);
      expect(extraMs).toBeLessThan(bucketMinutes * 60_000);
    }
  });
});

describe('fillBuckets', () => {
  const window = {
    from: at('2026-03-10T10:00:00.000Z'),
    to: at('2026-03-10T12:30:00.000Z'),
    bucketMinutes: 60,
  };
  const empty = { succeeded: 0, failed: 0, pending: 0, retrying: 0 };

  it('lists every bucket from the start to now, the empty ones with zeros', () => {
    const counted = [
      {
        start: at('2026-03-10T11:00:00.000Z'),
        succeeded: 2,
        failed: 1,
        pending: 3,
        retrying: 2,
      },
    ];
    expect(fillBuckets(window, counted)).toEqual([
      { start: at('2026-03-10T10:00:00.000Z'), ...empty },
      counted[0],
      { start: at('2026-03-10T12:00:00.000Z'), ...empty },
    ]);
  });

  it('includes the bucket that starts exactly now', () => {
    const buckets = fillBuckets(
      { ...window, to: at('2026-03-10T12:00:00.000Z') },
      [],
    );
    expect(buckets.map((b) => b.start)).toEqual([
      at('2026-03-10T10:00:00.000Z'),
      at('2026-03-10T11:00:00.000Z'),
      at('2026-03-10T12:00:00.000Z'),
    ]);
  });
});

describe('sumCounts', () => {
  it('adds up the buckets', () => {
    expect(
      sumCounts([
        { succeeded: 2, failed: 1, pending: 0, retrying: 0 },
        { succeeded: 0, failed: 0, pending: 0, retrying: 0 },
        { succeeded: 5, failed: 0, pending: 4, retrying: 3 },
      ]),
    ).toEqual({ succeeded: 7, failed: 1, pending: 4, retrying: 3 });
  });

  it('is all zeros for no buckets', () => {
    expect(sumCounts([])).toEqual({
      succeeded: 0,
      failed: 0,
      pending: 0,
      retrying: 0,
    });
  });
});
