import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  destination,
  duration,
  humanize,
  relativeTime,
  summarize,
  tone,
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
