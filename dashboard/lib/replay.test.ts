import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  failedReplaySummary,
  isReplayedFailure,
  latestByEndpoint,
  replayEligibility,
  replayErrorMessage,
  replayFailedMessage,
} from './replay.ts';
import type { DeliveryStatus } from './types.ts';

const row = (id: string, endpointId: string, status: DeliveryStatus) => ({
  id,
  endpointId,
  status,
});

describe('latestByEndpoint', () => {
  it('keeps the last delivery of each endpoint, the API listing oldest first', () => {
    const latest = latestByEndpoint([
      row('d1', 'x', 'FAILED'),
      row('d2', 'y', 'SUCCEEDED'),
      row('d3', 'x', 'PENDING'), // the replay of d1
    ]);

    assert.equal(latest.get('x')?.id, 'd3');
    assert.equal(latest.get('y')?.id, 'd2');
  });
});

describe('replayEligibility', () => {
  const enabled = { enabled: true };

  it('allows the latest, finished delivery to an enabled endpoint', () => {
    assert.deepEqual(
      replayEligibility({
        status: 'FAILED',
        isLatest: true,
        endpoint: enabled,
      }),
      { ok: true },
    );
    assert.deepEqual(
      replayEligibility({
        status: 'SUCCEEDED',
        isLatest: true,
        endpoint: enabled,
      }),
      { ok: true },
    );
  });

  it('refuses an old row: a newer delivery to that endpoint exists', () => {
    const result = replayEligibility({
      status: 'FAILED',
      isLatest: false,
      endpoint: enabled,
    });
    assert.deepEqual(result, {
      ok: false,
      reason: 'A newer delivery exists',
    });
  });

  it('refuses a delivery that is still in progress', () => {
    const result = replayEligibility({
      status: 'PENDING',
      isLatest: true,
      endpoint: enabled,
    });
    assert.deepEqual(result, { ok: false, reason: 'Delivery in progress' });
  });

  it('refuses a deleted endpoint and a disabled one, and says which', () => {
    assert.deepEqual(
      replayEligibility({
        status: 'FAILED',
        isLatest: true,
        endpoint: undefined,
      }),
      { ok: false, reason: 'Endpoint was deleted' },
    );
    assert.deepEqual(
      replayEligibility({
        status: 'FAILED',
        isLatest: true,
        endpoint: { enabled: false },
      }),
      { ok: false, reason: 'Endpoint is disabled' },
    );
  });
});

describe('isReplayedFailure', () => {
  it('marks a failed delivery that has a newer one to the same endpoint', () => {
    assert.equal(
      isReplayedFailure({ status: 'FAILED', isLatest: false }),
      true,
    );
  });

  it('leaves the latest delivery alone: nothing has replayed it', () => {
    assert.equal(
      isReplayedFailure({ status: 'FAILED', isLatest: true }),
      false,
    );
  });

  it('marks only failures, not other old rows', () => {
    assert.equal(
      isReplayedFailure({ status: 'SUCCEEDED', isLatest: false }),
      false,
    );
    assert.equal(
      isReplayedFailure({ status: 'PENDING', isLatest: false }),
      false,
    );
  });
});

describe('failedReplaySummary', () => {
  const latest = latestByEndpoint([
    row('d1', 'ok', 'FAILED'),
    row('d2', 'off', 'FAILED'),
    row('d3', 'gone', 'FAILED'),
    row('d4', 'fine', 'SUCCEEDED'),
  ]);
  const endpoints = new Map([
    ['ok', { enabled: true }],
    ['off', { enabled: false }],
    ['fine', { enabled: true }],
  ]);

  it('counts what a replay would send and what it would skip', () => {
    assert.deepEqual(failedReplaySummary(latest, endpoints), {
      replayable: 1,
      skipped: 2,
    });
  });

  it('has nothing to replay when every failed endpoint is disabled or deleted', () => {
    const none = new Map([['off', { enabled: false }]]);
    assert.deepEqual(
      failedReplaySummary(latestByEndpoint([row('d', 'off', 'FAILED')]), none),
      { replayable: 0, skipped: 1 },
    );
  });
});

describe('replayErrorMessage', () => {
  it('says the thing is gone for a 404', () => {
    assert.equal(
      replayErrorMessage(404, 'Endpoint not found'),
      'Not found: it was deleted in the meantime.',
    );
  });

  it('passes the API’s reason on for a 409', () => {
    assert.equal(
      replayErrorMessage(
        409,
        'A delivery of this event to this endpoint is already in progress',
      ),
      'A delivery of this event to this endpoint is already in progress',
    );
  });

  it('gives the status for anything else, and the API’s message', () => {
    assert.equal(
      replayErrorMessage(500, 'Internal server error'),
      'The API answered 500: Internal server error',
    );
  });

  it('reports no answer from the API (status 0) with its own words', () => {
    assert.equal(
      replayErrorMessage(0, "Can't reach the Hookrelay API at http://x."),
      "Can't reach the Hookrelay API at http://x.",
    );
  });
});

describe('replayFailedMessage', () => {
  it('reports what was queued and what was skipped', () => {
    assert.equal(
      replayFailedMessage(2, 1),
      'Replay queued for 2 endpoints. 1 endpoint skipped: disabled.',
    );
  });

  it('uses the singular', () => {
    assert.equal(replayFailedMessage(1, 0), 'Replay queued for 1 endpoint.');
  });

  it('says plainly that nothing was replayed', () => {
    assert.equal(
      replayFailedMessage(0, 2),
      'Nothing replayed: 2 endpoints skipped: disabled.',
    );
    assert.equal(replayFailedMessage(0, 0), 'Nothing to replay.');
  });
});
