import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import { newRequest, sendsToLogin } from '../test/fake-next.ts';
import { api, ApiError } from './api.ts';
import { startSession } from './session.ts';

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
  // Most tests here are not about the login: 'the login check' turns it on.
  process.env.DASHBOARD_LOGIN = 'off';
  newRequest();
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
    await api.createEndpoint({ url: 'https://example.com/' });
    await api.updateEndpoint(ENDPOINT_ID, { description: null });
    await api.deleteEndpoint(ENDPOINT_ID);
    await api.getEndpointSecret(ENDPOINT_ID);
    await api.rotateEndpointSecret(ENDPOINT_ID);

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
      { method: 'POST', url: 'http://api.test/v1/endpoints' },
      { method: 'PATCH', url: endpoint },
      { method: 'DELETE', url: endpoint },
      { method: 'GET', url: `${endpoint}/secret` },
      { method: 'POST', url: `${endpoint}/secret/rotate` },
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
      () => api.updateEndpoint(CRAFTED_ID, {}),
      () => api.deleteEndpoint(CRAFTED_ID),
      () => api.getEndpointSecret(CRAFTED_ID),
      () => api.rotateEndpointSecret(CRAFTED_ID),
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

describe('what the API answers', () => {
  const answerWith = (response: Response) => {
    globalThis.fetch = (async () => response) as typeof fetch;
  };
  const failure = (status: number, message: unknown) =>
    answerWith(Response.json({ message }, { status }));

  it('keeps each message of a 400, and joins them for the pages', async () => {
    failure(400, ['url must be a URL address', 'eventTypes must be an array']);
    await assert.rejects(api.createEndpoint({}), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 400);
      assert.deepEqual(error.messages, [
        'url must be a URL address',
        'eventTypes must be an array',
      ]);
      assert.equal(
        error.message,
        'url must be a URL address; eventTypes must be an array',
      );
      return true;
    });
  });

  it('has one message when the API sends one', async () => {
    failure(409, 'Too many endpoints');
    await assert.rejects(api.createEndpoint({}), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.deepEqual(error.messages, ['Too many endpoints']);
      return true;
    });
  });

  // DELETE answers 204 No Content.
  it('takes an answer without a body for a success', async () => {
    answerWith(new Response(null, { status: 204 }));
    assert.equal(await api.deleteEndpoint(ENDPOINT_ID), undefined);
  });
});

describe('the timeout on API calls', () => {
  // The real AbortSignal.timeout, so the abort carries the real TimeoutError,
  // but a test waits a few milliseconds instead of 10 s.
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);

  const assertTimedOut = (promise: Promise<unknown>, after = '10 s') =>
    assert.rejects(promise, (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 0);
      assert.ok(error.message.endsWith(`timed out after ${after}.`));
      return true;
    });

  // An API that never answers, and limits that pass after 20 ms. Returns the
  // limits that were asked for.
  const neverAnswers = (t: TestContext) => {
    const timeout = t.mock.method(AbortSignal, 'timeout', () =>
      realTimeout(20),
    );
    // A real fetch holds a socket while the request is in flight, and that
    // keeps Node's event loop running. This fake holds nothing, and the timer
    // behind AbortSignal.timeout is unref'd on purpose, so the loop would run
    // dry before the 20 ms are up. Node 22's test runner reads an empty loop
    // as "nothing more will happen" and cancels every test still pending.
    // Node 26's waits, so without this handle the test passes there and fails
    // only on Node 22, which CI runs. This handle stands in for the socket,
    // and t.after lets go of it.
    const socket = setInterval(() => {}, 1000);
    t.after(() => clearInterval(socket));
    // Like the real fetch, it rejects with the signal's reason when it aborts.
    globalThis.fetch = ((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      })) as typeof fetch;
    return () => timeout.mock.calls.map((call) => call.arguments);
  };

  // `timeout`: if a regression made the call wait for the real 10 s, or forever,
  // the test fails instead of hanging.
  it(
    'gives up on an API that never answers, quickly',
    { timeout: 1000 },
    async (t) => {
      const limits = neverAnswers(t);
      await assertTimedOut(api.listEndpoints());
      assert.deepEqual(limits(), [[10_000]]);
    },
  );

  // The API deletes the whole delivery history before it answers.
  it('waits 60 s for a delete', { timeout: 1000 }, async (t) => {
    const limits = neverAnswers(t);
    await assertTimedOut(api.deleteEndpoint(ENDPOINT_ID), '60 s');
    assert.deepEqual(limits(), [[60_000]]);
  });

  // What Node's real fetch throws is what lib/api.ts has to recognise, so this
  // is also tried against a real server and the real fetch.
  type Handler = (req: IncomingMessage, res: ServerResponse) => void;
  const hangs: [string, Handler][] = [
    ['never answers', () => {}],
    [
      'stops in the middle of the answer',
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"data":[');
      },
    ],
  ];
  for (const [label, handler] of hangs) {
    it(
      `gives up on a real server that ${label}`,
      { timeout: 2000 },
      async (t) => {
        t.mock.method(AbortSignal, 'timeout', () => realTimeout(100));
        const server = createServer(handler);
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        );
        t.after(() => {
          server.closeAllConnections();
          server.close();
        });
        const { port } = server.address() as AddressInfo;
        process.env.HOOKRELAY_API_URL = `http://127.0.0.1:${port}`;
        globalThis.fetch = realFetch;

        await assertTimedOut(api.listEndpoints());
      },
    );
  }

  it("still says it can't reach the API when the connection fails", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;

    await assert.rejects(api.listEndpoints(), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 0);
      assert.equal(
        error.message,
        "Can't reach the Hookrelay API at http://api.test.",
      );
      return true;
    });
  });
});

describe('the login check', () => {
  const PASSWORD = 'correct-horse-battery';

  beforeEach(() => {
    delete process.env.DASHBOARD_LOGIN;
    process.env.DASHBOARD_PASSWORD = PASSWORD;
  });

  // Whatever `api` has, also a function added later: each one is called with
  // two ids, which every one of them accepts as arguments.
  type Call = (...args: unknown[]) => Promise<unknown>;
  for (const [name, call] of Object.entries(api)) {
    it(`sends ${name} without a session to the login page, not to the API`, async () => {
      await assert.rejects((call as Call)(EVENT_ID, ENDPOINT_ID), sendsToLogin);
      assert.deepEqual(calls, []);
    });
  }

  it('makes the call of a logged-in request', async () => {
    await startSession(PASSWORD);
    await api.getEvent(EVENT_ID);
    assert.equal(calls.length, 1);
  });

  it('asks who is there before it says what is wrong with its own settings', async () => {
    delete process.env.HOOKRELAY_API_KEY;
    await assert.rejects(api.listEvents({}), sendsToLogin);
  });
});

describe('the API key from a file (HOOKRELAY_API_KEY_FILE)', () => {
  let dir: string;
  let file: string;
  let sent: (string | undefined)[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hookrelay-key-'));
    file = join(dir, 'api-key');
    // Compose passes a variable that isn't set in .env as an empty string.
    process.env.HOOKRELAY_API_KEY = '';
    process.env.HOOKRELAY_API_KEY_FILE = file;
    sent = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sent.push(new Headers(init.headers).get('authorization') ?? undefined);
      return Response.json({});
    }) as typeof fetch;
  });

  afterEach(() => {
    delete process.env.HOOKRELAY_API_KEY_FILE;
    rmSync(dir, { recursive: true, force: true });
  });

  const namesTheFile = (error: unknown) =>
    error instanceof ApiError &&
    error.message.includes('HOOKRELAY_API_KEY_FILE') &&
    error.message.includes(file);

  // The demo writes the file while the dashboard is already running.
  it('looks for the file again on every call', async () => {
    await assert.rejects(api.listEvents({}), namesTheFile);
    assert.deepEqual(sent, []);

    writeFileSync(file, 'first-key\n');
    await api.listEvents({});
    writeFileSync(file, 'second-key');
    await api.listEvents({});

    assert.deepEqual(sent, ['Bearer first-key', 'Bearer second-key']);
  });

  it('treats an empty file like a missing one', async () => {
    writeFileSync(file, '\n');

    await assert.rejects(api.listEvents({}), namesTheFile);
    assert.deepEqual(sent, []);
  });

  it('prefers HOOKRELAY_API_KEY when both are set', async () => {
    process.env.HOOKRELAY_API_KEY = 'from-the-variable';
    writeFileSync(file, 'from-the-file');

    await api.listEvents({});

    assert.deepEqual(sent, ['Bearer from-the-variable']);
  });
});
