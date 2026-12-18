import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { lookupEndpoints } from './endpoint-lookup.ts';
import type { Endpoint } from './types.ts';

const endpoint = (id: string, enabled = true): Endpoint => ({
  id,
  type: 'HTTP',
  url: `https://example.test/${id}`,
  telegramChatId: null,
  description: null,
  eventTypes: ['*'],
  enabled,
  disabledReason: null,
  disabledAt: null,
  consecutiveFailures: 0,
  rateLimitPerSecond: null,
  createdAt: '2026-12-07T12:00:00Z',
});

describe('lookupEndpoints', () => {
  it('returns the endpoints it found, by id', async () => {
    const found = await lookupEndpoints(['ep_1', 'ep_2'], async (id) =>
      endpoint(id),
    );
    assert.deepEqual([...found.keys()], ['ep_1', 'ep_2']);
    assert.equal(found.get('ep_2')?.url, 'https://example.test/ep_2');
  });

  it('fetches each distinct id once', async () => {
    const fetched: string[] = [];
    await lookupEndpoints(['ep_1', 'ep_2', 'ep_1', 'ep_1'], async (id) => {
      fetched.push(id);
      return endpoint(id);
    });
    assert.deepEqual(fetched.sort(), ['ep_1', 'ep_2']);
  });

  // Every fetch must have started before the first one finishes. If the
  // lookups ran one after another, `started` would only ever reach 1 here.
  it('fetches in parallel, not one after another', async () => {
    let started = 0;
    const found = await lookupEndpoints(
      ['ep_1', 'ep_2', 'ep_3'],
      async (id) => {
        started++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(started, 3);
        return endpoint(id);
      },
    );
    assert.equal(found.size, 3);
  });

  it('leaves out an endpoint that no longer exists (fetch gave null)', async () => {
    const found = await lookupEndpoints(['ep_1', 'ep_gone'], async (id) =>
      id === 'ep_gone' ? null : endpoint(id),
    );
    assert.deepEqual([...found.keys()], ['ep_1']);
    assert.equal(found.has('ep_gone'), false);
  });

  it('keeps disabled endpoints, so the page can disable their Replay button', async () => {
    const found = await lookupEndpoints(['ep_off'], async (id) =>
      endpoint(id, false),
    );
    assert.equal(found.get('ep_off')?.enabled, false);
  });

  it('returns an empty map, and fetches nothing, for no ids', async () => {
    let fetched = 0;
    const found = await lookupEndpoints([], async () => {
      fetched++;
      return null;
    });
    assert.equal(found.size, 0);
    assert.equal(fetched, 0);
  });

  it('lets any other error through instead of hiding it', async () => {
    await assert.rejects(
      lookupEndpoints(['ep_1', 'ep_2'], async (id) => {
        if (id === 'ep_2') throw new Error('API down');
        return endpoint(id);
      }),
      /API down/,
    );
  });
});
