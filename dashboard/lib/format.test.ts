import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  count,
  destination,
  duration,
  humanize,
  plural,
  relativeTime,
  shareDelivered,
  summarize,
  tone,
  utcClock,
  utcTime,
} from './format.ts';

const now = new Date('2026-12-07T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

describe('relativeTime', () => {
  it('rounds down to the largest unit', () => {
    assert.equal(relativeTime(ago(2_000), now), 'just now');
    assert.equal(relativeTime(ago(42_000), now), '42s ago');
    assert.equal(relativeTime(ago(5 * 60_000 + 59_000), now), '5m ago');
    assert.equal(relativeTime(ago(3 * 3_600_000), now), '3h ago');
    assert.equal(relativeTime(ago(2 * 86_400_000), now), '2d ago');
  });

  it('describes future times (next retry)', () => {
    assert.equal(relativeTime(ago(-5 * 60_000), now), 'in 5m');
  });
});

describe('duration', () => {
  it('uses ms below a second and seconds above', () => {
    assert.equal(duration(87), '87 ms');
    assert.equal(duration(1530), '1.5 s');
  });

  // A delivery that was retried for hours.
  it('uses minutes and hours for long times', () => {
    assert.equal(duration(59_000), '59.0 s');
    assert.equal(duration(60_000), '1.0 min');
    assert.equal(duration(252_000), '4.2 min');
    assert.equal(duration(3_600_000), '1.0 h');
    assert.equal(duration(12 * 3_600_000 + 1_800_000), '12.5 h');
  });
});

describe('count and plural', () => {
  it('separates thousands', () => {
    assert.equal(count(0), '0');
    assert.equal(count(1_234_567), '1,234,567');
  });

  it('picks the singular for exactly one', () => {
    assert.equal(plural(1, 'endpoint'), '1 endpoint');
    assert.equal(plural(0, 'endpoint'), '0 endpoints');
    assert.equal(plural(12_000, 'endpoint'), '12,000 endpoints');
  });

  it('takes the plural where an "s" is not enough', () => {
    assert.equal(plural(1, 'delivery', 'deliveries'), '1 delivery');
    assert.equal(plural(2, 'delivery', 'deliveries'), '2 deliveries');
  });
});

describe('shareDelivered', () => {
  it('is the share of the finished deliveries that succeeded', () => {
    assert.equal(shareDelivered(10, 0), '100%');
    assert.equal(shareDelivered(1, 1), '50%');
    assert.equal(shareDelivered(999, 1), '99.9%');
    assert.equal(shareDelivered(2, 1), '66.6%');
    assert.equal(shareDelivered(0, 5), '0%');
  });

  it('has no value while nothing has finished', () => {
    assert.equal(shareDelivered(0, 0), null);
  });

  // Rounding must not hide a failure, or a success.
  it('never rounds to 100% or to 0%', () => {
    assert.equal(shareDelivered(999_999, 1), '99.9%');
    assert.equal(shareDelivered(1, 999_999), 'under 0.1%');
  });
});

describe('utcClock', () => {
  const at = new Date('2026-12-26T14:30:00Z');

  it('is the time of day for today, in UTC', () => {
    assert.equal(utcClock('2026-12-26T14:02:59Z', at), '14:02 UTC');
    assert.equal(utcClock('2026-12-26T00:00:00Z', at), '00:00 UTC');
  });

  it('says the day for any other day', () => {
    assert.equal(utcClock('2026-12-25T23:59:00Z', at), '25 Dec, 23:59 UTC');
    assert.equal(utcClock('2026-11-03T08:05:00Z', at), '3 Nov, 08:05 UTC');
  });
});

describe('tone', () => {
  it('maps statuses and outcomes to badge colours', () => {
    assert.equal(tone('SUCCEEDED'), 'good');
    assert.equal(tone('RETRYABLE_FAILURE'), 'warn');
    assert.equal(tone('PENDING'), 'warn');
    assert.equal(tone('FAILED'), 'bad');
    assert.equal(tone('disabled'), 'bad');
    assert.equal(tone('something else'), 'muted');
  });
});

describe('humanize / destination / summarize', () => {
  it('formats enum values for people', () => {
    assert.equal(humanize('PERMANENT_FAILURE'), 'permanent failure');
  });

  it('shows the URL or the Telegram chat', () => {
    assert.equal(
      destination({
        type: 'HTTP',
        url: 'https://x.test/h',
        telegramChatId: null,
      }),
      'https://x.test/h',
    );
    assert.equal(
      destination({ type: 'TELEGRAM', url: null, telegramChatId: '-100' }),
      'Telegram chat -100',
    );
  });

  it('counts deliveries by status', () => {
    assert.equal(summarize([]), 'no subscribers');
    assert.equal(
      summarize(['SUCCEEDED', 'FAILED', 'SUCCEEDED']),
      '2 succeeded · 1 failed',
    );
  });
});

describe('utcTime', () => {
  it('writes the instant in UTC, with the zone, whatever the machine’s zone is', () => {
    assert.equal(
      utcTime('2026-12-22T10:21:09.501Z'),
      '2026-12-22 10:21:09 UTC',
    );
  });

  it('converts an offset to UTC', () => {
    assert.equal(
      utcTime('2026-12-22T15:21:09+05:00'),
      '2026-12-22 10:21:09 UTC',
    );
  });
});
