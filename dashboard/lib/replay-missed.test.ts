import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RANGES,
  replayInBatches,
  replayMissedMessage,
  sinceFor,
} from './replay-missed.ts';

const now = Date.parse('2026-12-26T12:00:00.000Z');

describe('sinceFor', () => {
  it('is the moment the range began, with its zone', () => {
    assert.equal(sinceFor('hour', now), '2026-12-26T11:00:00.000Z');
    assert.equal(sinceFor('day', now), '2026-12-25T12:00:00.000Z');
    assert.equal(sinceFor('week', now), '2026-12-19T12:00:00.000Z');
    assert.equal(sinceFor('month', now), '2026-11-26T12:00:00.000Z');
  });

  it('is nothing for a range the form does not offer', () => {
    assert.equal(sinceFor('year', now), undefined);
    assert.equal(sinceFor(undefined, now), undefined);
  });

  it('knows every range the form offers', () => {
    for (const { value } of RANGES) assert.ok(sinceFor(value, now), value);
  });
});

/** An API whose batches are these, one per call, and a clock it moves. */
function fakeApi(
  batches: { replayed: number; nextCursor: string | null }[],
  msPerCall = 100,
) {
  let time = 0;
  const cursors: (string | undefined)[] = [];
  return {
    cursors,
    now: () => time,
    call: async (cursor: string | undefined) => {
      cursors.push(cursor);
      time += msPerCall;
      const batch = batches.shift();
      if (!batch) throw new Error('called once too often');
      return batch;
    },
  };
}

describe('replayInBatches', () => {
  it('follows the cursor until there is none, adding up', async () => {
    const api = fakeApi([
      { replayed: 2, nextCursor: 'a' },
      { replayed: 0, nextCursor: 'b' }, // a batch can have nothing to replay
      { replayed: 1, nextCursor: null },
    ]);
    const pass = await replayInBatches(api.call, undefined, { now: api.now });

    assert.deepEqual(pass, { replayed: 3, cursor: null });
    assert.deepEqual(api.cursors, [undefined, 'a', 'b']);
  });

  it('goes on from the cursor it is given', async () => {
    const api = fakeApi([{ replayed: 4, nextCursor: null }]);
    await replayInBatches(api.call, 'c', { now: api.now });

    assert.deepEqual(api.cursors, ['c']);
  });

  it('stops calling after 15 s and says where to go on', async () => {
    const api = fakeApi(
      [
        { replayed: 5, nextCursor: 'a' },
        { replayed: 5, nextCursor: 'b' },
        { replayed: 5, nextCursor: 'c' },
      ],
      6000,
    );
    const pass = await replayInBatches(api.call, undefined, { now: api.now });

    // Calls at 0, 6 and 12 s; none after 18 s.
    assert.deepEqual(pass, { replayed: 15, cursor: 'c' });
  });

  it('keeps what was done, and the place, when a call fails', async () => {
    const refusal = new Error('disabled');
    let calls = 0;
    const pass = await replayInBatches(async () => {
      calls += 1;
      if (calls > 1) throw refusal;
      return { replayed: 2, nextCursor: 'a' };
    }, undefined);

    assert.deepEqual(pass, { replayed: 2, cursor: 'a', error: refusal });
  });

  it('has no place to go on from when the first call of a pass fails', async () => {
    const refusal = new Error('no');
    const pass = await replayInBatches(async () => {
      throw refusal;
    }, undefined);

    assert.deepEqual(pass, { replayed: 0, cursor: null, error: refusal });
  });
});

describe('replayMissedMessage', () => {
  it('says how many were queued, or that nothing was missed', () => {
    assert.equal(
      replayMissedMessage(12, false),
      '12 missed events queued for delivery.',
    );
    assert.equal(
      replayMissedMessage(1, false),
      '1 missed event queued for delivery.',
    );
    assert.equal(
      replayMissedMessage(0, false),
      'Nothing was missed in that time.',
    );
  });

  it('says that there is more, and what to do', () => {
    assert.equal(
      replayMissedMessage(12, true),
      '12 missed events queued so far. There are more events to check: press Continue.',
    );
    assert.equal(
      replayMissedMessage(0, true),
      'None missed so far. There are more events to check: press Continue.',
    );
  });

  it('gives the reason it stopped, after what was done', () => {
    assert.equal(
      replayMissedMessage(3, true, 'Endpoint is disabled; re-enable it first'),
      '3 missed events queued, then it stopped: Endpoint is disabled; re-enable it first',
    );
    assert.equal(
      replayMissedMessage(0, false, 'Endpoint is disabled; re-enable it first'),
      'Endpoint is disabled; re-enable it first',
    );
  });
});
