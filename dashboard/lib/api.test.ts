import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { api, ApiError } from './api.ts';

// These tests run with `--conditions=react-server` (see "test" in package.json):
// lib/api.ts imports `server-only`, which throws unless Node resolves it the way
// Next does on the server.

// An id as Prisma makes it (cuid): "c" and 24 lowercase letters or digits.
const EVENT_ID = 'cmxmuu9ih000bx2ijjc1fusxk';
const ENDPOINT_ID = 'cmxmuu9ih000dx2ijq8w3nvta';
// The id from the review: it climbs out of /v1/events/ onto another path.
const CRAFTED_ID = 'x/../../endpoints/E/secret/rotate?';

const realFetch = globalThis.fetch;
let calls: { url: string; method?: string }[];

beforeEach(() => {
  process.env.HOOKRELAY_API_URL = 'http://api.test';
  process.env.HOOKRELAY_API_KEY = 'key';
  calls = [];
  globalThis.fetch = (async (url: string, init?: { method?: string }) => {
    calls.push({ url, method: init?.method });
    return Response.json({});
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const isNotFound = (error: unknown) =>
  error instanceof ApiError && error.status === 404;

describe('ids in API paths', () => {
  it('sends real ids in the same paths as before', async () => {
    await api.getEndpoint(ENDPOINT_ID);
    await api.listEndpointDeliveries(ENDPOINT_ID, { status: 'FAILED' });
    await api.setEndpointEnabled(ENDPOINT_ID, false);
    await api.getEvent(EVENT_ID);
    await api.listAttempts(EVENT_ID);
    await api.replayFailed(EVENT_ID);
    await api.replayToEndpoint(EVENT_ID, ENDPOINT_ID);

    const endpoint = `http://api.test/v1/endpoints/${ENDPOINT_ID}`;
    const event = `http://api.test/v1/events/${EVENT_ID}`;
    assert.deepEqual(calls, [
      { method: 'GET', url: endpoint },
      { method: 'GET', url: `${endpoint}/deliveries?limit=50&status=FAILED` },
      { method: 'PATCH', url: endpoint },
      { method: 'GET', url: event },
      { method: 'GET', url: `${event}/attempts` },
      { method: 'POST', url: `${event}/replay` },
      { method: 'POST', url: `${event}/endpoints/${ENDPOINT_ID}/replay` },
    ]);
  });

  it('refuses the crafted id without calling fetch', async () => {
    await assert.rejects(api.replayFailed(CRAFTED_ID), isNotFound);
    assert.deepEqual(calls, []);
  });

  it('refuses a bad id in every call that takes one', async () => {
    const withBadId = [
      () => api.getEndpoint(CRAFTED_ID),
      () => api.listEndpointDeliveries(CRAFTED_ID, {}),
      () => api.setEndpointEnabled(CRAFTED_ID, false),
      () => api.getEvent(CRAFTED_ID),
      () => api.listAttempts(CRAFTED_ID),
      () => api.replayFailed(CRAFTED_ID),
      () => api.replayToEndpoint(CRAFTED_ID, ENDPOINT_ID),
      () => api.replayToEndpoint(EVENT_ID, CRAFTED_ID),
    ];
    for (const call of withBadId) await assert.rejects(call(), isNotFound);
    assert.deepEqual(calls, []);
  });
});

// The rule is the API's (ResourceIdPipe), so these are the cases of its spec,
// src/common/resource-id.pipe.spec.ts, one for one.
describe('the id rule', () => {
  const accepted = [
    ['an ID as Prisma makes it (cuid)', 'cmxmuu9ih000bx2ijjc1fusxk'],
    ['all zeros', `c${'0'.repeat(24)}`],
    ['a cuid2', 'tz4a98xxat96iws9zmbrgj3a'],
    ['a UUID', '3f2504e0-4f89-11d3-9a0c-0305e82c3301'],
    ['a nanoid', 'V1StGXR8_Z5jdHi6B-myT'],
    ['a readable ID such as a test gives its rows', 'row01'],
    ['one with a prefix and dashes', `ep-c${'a'.repeat(24)}`],
    ['one character', 'x'],
    ['64 characters, the longest', 'a'.repeat(64)],
  ];
  for (const [label, id] of accepted) {
    it(`sends ${label}, unchanged`, async () => {
      await api.getEvent(id);
      assert.deepEqual(calls, [
        { method: 'GET', url: `http://api.test/v1/events/${id}` },
      ]);
    });
  }

  const refused = [
    ['empty', ''],
    ['65 characters, one too many', 'a'.repeat(65)],
    ['a very long string', 'a'.repeat(5000)],
    ['only a NUL', '\u0000'],
    ['with a NUL', `c${'a'.repeat(11)}\u0000${'a'.repeat(12)}`],
    ['with a trailing newline', `c${'a'.repeat(24)}\n`],
    ['with a leading space', ` c${'a'.repeat(23)}`],
    ['with a tab', `c${'a'.repeat(11)}\t${'a'.repeat(12)}`],
    ['with a dot', 'a.b'],
    ['with a slash', 'a/b'],
    ['a path', '../../etc/passwd'],
    ['with a percent sign', 'a%2Fb'],
    ['with a quote', "a'b"],
    ['an SQL fragment', "' OR 1=1 --"],
    ['with other digits (Arabic-Indic)', `c${'٠'.repeat(24)}`],
    ['non-ASCII letters', 'идентификатор'],
    ['an emoji', '🚀'],
    ['a lone surrogate', `c${'a'.repeat(23)}\ud800`],
  ];
  for (const [label, id] of refused) {
    it(`answers 404 for an ID (${label}), without calling fetch`, async () => {
      await assert.rejects(api.getEvent(id), isNotFound);
      assert.deepEqual(calls, []);
    });
  }

  // A Server Action takes whatever the browser posts, whatever its TypeScript type says.
  for (const value of [undefined, null, 42, {}, ['a']]) {
    it(`answers 404 for ${JSON.stringify(value) ?? 'undefined'}, which is no string at all`, async () => {
      await assert.rejects(api.getEvent(value as never), isNotFound);
      assert.deepEqual(calls, []);
    });
  }
});
