import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { overviewAnswer, parseRange, RANGES } from './overview.ts';
import type { Stats, StatsCounts } from './types.ts';

const [hour, day, week] = RANGES;

const none: StatsCounts = { succeeded: 0, failed: 0, pending: 0, retrying: 0 };

/** A quiet day, as the API answers it: nothing sent, nothing wrong. */
function stats(
  totals: Partial<StatsCounts> = {},
  rest: Partial<Stats> = {},
): Stats {
  return {
    from: '2026-12-25T14:00:00.000Z',
    to: '2026-12-26T14:32:00.000Z',
    totals: { ...none, ...totals },
    latencyMs: null,
    waitingSince: null,
    bucketMinutes: 60,
    buckets: [],
    failingEndpoints: [],
    failingEndpointCount: 0,
    needsAttentionCount: 0,
    ...rest,
  };
}

/** The answer's statements, as plain lines. */
const lines = (input: Stats, range = day) =>
  overviewAnswer(input, range).statements.map((s) => s.text);

/** `minutes` before the answer's `to`. */
const ago = (minutes: number) =>
  new Date(Date.parse('2026-12-26T14:32:00Z') - minutes * 60_000).toISOString();

describe('when nothing is wrong', () => {
  it('says that everything was delivered, for the time it looked at', () => {
    const answer = overviewAnswer(stats({ succeeded: 1200 }), day);
    assert.equal(answer.tone, 'good');
    assert.deepEqual(
      answer.statements.map((s) => s.text),
      ['Everything from the last 24 hours was delivered.'],
    );
  });

  it('names the other time ranges too', () => {
    assert.deepEqual(lines(stats({ succeeded: 1 }), hour), [
      'Everything from the last hour was delivered.',
    ]);
    assert.deepEqual(lines(stats(), week), [
      'Nothing was sent in the last 7 days.',
    ]);
  });

  it('says what is still on its way, without claiming it arrived', () => {
    assert.deepEqual(lines(stats({ succeeded: 9, pending: 3 })), [
      'Everything from the last 24 hours was delivered, apart from 3 still on their way.',
    ]);
    assert.deepEqual(lines(stats({ succeeded: 9, pending: 1 })), [
      'Everything from the last 24 hours was delivered, apart from 1 still on its way.',
    ]);
  });

  // Failures that were all replayed: the replays got through, so nothing is
  // missing, even though the failed deliveries are still counted.
  it('counts a failure that was replayed as delivered by its replay', () => {
    assert.deepEqual(lines(stats({ succeeded: 12, failed: 3 })), [
      'Everything from the last 24 hours was delivered.',
    ]);
  });

  it('does not say "delivered" when nothing has arrived yet', () => {
    const answer = overviewAnswer(stats({ pending: 2 }), day);
    assert.equal(answer.tone, 'muted');
    assert.deepEqual(
      answer.statements.map((s) => s.text),
      ['2 deliveries from the last 24 hours are on their way.'],
    );
    assert.deepEqual(lines(stats({ pending: 1 })), [
      '1 delivery from the last 24 hours is on its way.',
    ]);
  });

  it('says that nothing was sent', () => {
    const answer = overviewAnswer(stats(), day);
    assert.equal(answer.tone, 'muted');
    assert.deepEqual(
      answer.statements.map((s) => s.text),
      ['Nothing was sent in the last 24 hours.'],
    );
  });
});

describe('when something needs a person', () => {
  it('leads with how many endpoints need attention', () => {
    const answer = overviewAnswer(
      stats({ succeeded: 9, failed: 4 }, { needsAttentionCount: 3 }),
      day,
    );
    assert.equal(answer.tone, 'bad');
    assert.deepEqual(
      answer.statements.map((s) => s.text),
      ['3 endpoints need your attention.'],
    );
    assert.deepEqual(lines(stats({}, { needsAttentionCount: 1 })), [
      '1 endpoint needs your attention.',
    ]);
  });

  // Only retries: the failing endpoint is listed, but nobody has to act yet.
  it('says that failed deliveries will be tried again', () => {
    const answer = overviewAnswer(
      stats(
        { succeeded: 9, pending: 12, retrying: 12 },
        { failingEndpointCount: 1 },
      ),
      day,
    );
    assert.equal(answer.tone, 'warn');
    assert.deepEqual(
      answer.statements.map((s) => s.text),
      ['12 deliveries from the last 24 hours failed and will be tried again.'],
    );
    assert.deepEqual(lines(stats({ pending: 1, retrying: 1 })), [
      '1 delivery from the last 24 hours failed and will be tried again.',
    ]);
  });
});

describe('when deliveries are never tried', () => {
  it('says since when, and what to check', () => {
    const answer = overviewAnswer(
      stats({ pending: 12 }, { waitingSince: ago(30) }),
      day,
    );
    assert.equal(answer.tone, 'warn');
    assert.deepEqual(answer.statements, [
      {
        text: '12 deliveries are waiting for their first attempt, the oldest since 14:02 UTC.',
        hint: 'If that doesn’t change, check that the worker is running, or whether a rate limit is too low.',
      },
    ]);
  });

  it('counts only those never tried, not the retries', () => {
    assert.deepEqual(
      lines(stats({ pending: 5, retrying: 4 }, { waitingSince: ago(30) })),
      [
        '1 delivery has been waiting for its first attempt since 14:02 UTC.',
        '4 deliveries from the last 24 hours failed and will be tried again.',
      ],
    );
  });

  // The count is of the time looked at; one older than that isn't in it.
  it('gives no number for a wait that began before the time looked at', () => {
    assert.deepEqual(
      lines(
        stats({ pending: 2 }, { waitingSince: '2026-12-24T09:00:00.000Z' }),
      ),
      [
        'A delivery has been waiting for its first attempt since 24 Dec, 09:00 UTC.',
      ],
    );
  });

  // A delivery is tried within seconds. After two minutes something is wrong.
  it('starts after two minutes, not at two', () => {
    const waiting = (since: string) =>
      lines(stats({ succeeded: 1, pending: 1 }, { waitingSince: since }));
    assert.deepEqual(waiting(ago(2)), [
      'Everything from the last 24 hours was delivered, apart from 1 still on its way.',
    ]);
    assert.match(waiting(ago(2.02))[0], /has been waiting/);
  });
});

describe('several problems at once', () => {
  it('lists them worst first, the first as the heading', () => {
    const answer = overviewAnswer(
      stats(
        { succeeded: 9, failed: 2, pending: 15, retrying: 12 },
        { needsAttentionCount: 2, waitingSince: ago(10) },
      ),
      day,
    );
    assert.equal(answer.tone, 'bad');
    assert.deepEqual(
      answer.statements.map((s) => s.text),
      [
        '2 endpoints need your attention.',
        '3 deliveries are waiting for their first attempt, the oldest since 14:22 UTC.',
        '12 deliveries from the last 24 hours failed and will be tried again.',
      ],
    );
  });
});

describe('parseRange', () => {
  it('takes the three ranges offered', () => {
    assert.equal(parseRange('1').hours, 1);
    assert.equal(parseRange('24').hours, 24);
    assert.equal(parseRange('168').hours, 168);
  });

  it('falls back to 24 hours for anything else', () => {
    for (const value of [undefined, '', '5', '024', 'abc', ['1', '168']]) {
      assert.equal(parseRange(value).hours, 24, String(value));
    }
  });
});
