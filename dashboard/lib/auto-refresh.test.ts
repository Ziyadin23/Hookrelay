import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POLL_WINDOW_MS, shouldPoll } from './auto-refresh.ts';

const now = Date.parse('2026-12-20T12:00:00Z');
const inMs = (ms: number) => new Date(now + ms).toISOString();

const pending = (nextAttemptAt: string | null) => ({
  status: 'PENDING' as const,
  nextAttemptAt,
});

describe('shouldPoll', () => {
  it('does not poll in a hidden tab, even if an attempt is due', () => {
    assert.equal(shouldPoll([pending(inMs(0))], true, now), false);
  });

  it('does not poll when there are no pending deliveries', () => {
    assert.equal(shouldPoll([], false, now), false);
    assert.equal(
      shouldPoll(
        [
          { status: 'SUCCEEDED', nextAttemptAt: null },
          { status: 'FAILED', nextAttemptAt: null },
        ],
        false,
        now,
      ),
      false,
    );
  });

  it('does not poll while the next attempt is hours away', () => {
    const tenHours = 10 * 60 * 60 * 1000;
    assert.equal(shouldPoll([pending(inMs(tenHours))], false, now), false);
  });

  it('polls when a pending delivery is due within the window', () => {
    assert.equal(shouldPoll([pending(inMs(30_000))], false, now), true);
    assert.equal(shouldPoll([pending(inMs(POLL_WINDOW_MS))], false, now), true);
    assert.equal(
      shouldPoll([pending(inMs(POLL_WINDOW_MS + 1))], false, now),
      false,
    );
  });

  it('polls when the attempt is overdue or running now', () => {
    assert.equal(shouldPoll([pending(inMs(-5_000))], false, now), true);
  });

  it('polls when a pending delivery has no next attempt time', () => {
    assert.equal(shouldPoll([pending(null)], false, now), true);
  });

  it('looks at every delivery, and ignores finished ones', () => {
    const far = pending(inMs(10 * 60 * 60 * 1000));
    const soon = pending(inMs(10_000));
    assert.equal(shouldPoll([far, soon], false, now), true);
    // A finished delivery's stale time must not keep polling alive.
    assert.equal(
      shouldPoll(
        [far, { status: 'FAILED', nextAttemptAt: inMs(10_000) }],
        false,
        now,
      ),
      false,
    );
  });
});
