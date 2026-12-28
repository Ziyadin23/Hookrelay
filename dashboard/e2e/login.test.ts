// The login, tried from outside on the built dashboard (run `npm run build`
// first): it runs against a fake API that writes down what it is asked, so a
// test can say that nothing got through.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createSessionToken,
  deriveSessionKey,
  SESSION_LIFETIME_MS,
} from '../lib/session-token.ts';

const PASSWORD = 'correct-horse-battery';
const COOKIE = 'hookrelay_session';
// Words that only the fake API knows: a response with one gave data away.
const DATA = /secret\.order|SECRET-PAYLOAD|secret-receiver/;
const SIGNING_SECRET = 'whsec_SECRET-PAYLOAD-KEY';
const PAGES = [
  '/',
  '/events',
  '/events/evt1',
  '/endpoints',
  '/endpoints/ep1',
  '/endpoints/ep1?status=FAILED',
  '/endpoints/ep1/edit',
];
// A page with no data of its own, but behind the login like the others.
const FORM_PAGE = '/endpoints/new';

// ---- the fake API -----------------------------------------------------------

const now = new Date().toISOString();
const delivery = {
  id: 'dlv1',
  endpointId: 'ep1',
  status: 'FAILED',
  attemptCount: 8,
  nextAttemptAt: null,
  lastError: 'HTTP 500',
  isReplay: false,
  completedAt: now,
  createdAt: now,
};
const endpoint = {
  id: 'ep1',
  type: 'HTTP',
  url: 'https://secret-receiver.example/hook',
  telegramChatId: null,
  description: null,
  eventTypes: [],
  enabled: true,
  disabledReason: null,
  disabledAt: null,
  consecutiveFailures: 0,
  rateLimitPerSecond: null,
  createdAt: now,
};
const event = {
  id: 'evt1',
  eventType: 'secret.order',
  payload: { card: 'SECRET-PAYLOAD' },
  createdAt: now,
};
const counts = { PENDING: 0, SUCCEEDED: 0, FAILED: 1 };
// Failed once, and waiting an hour for its next attempt.
const waiting = {
  ...delivery,
  status: 'PENDING',
  attemptCount: 1,
  nextAttemptAt: new Date(Date.now() + 3_600_000).toISOString(),
  completedAt: null,
};
const sent = { succeeded: 40, failed: 2, pending: 0, retrying: 0 };
const stats = {
  from: now,
  to: now,
  totals: sent,
  latencyMs: { p50: 120, p95: 2400 },
  waitingSince: null,
  bucketMinutes: 60,
  buckets: [{ start: now, ...sent }],
  failingEndpoints: [
    {
      id: 'ep1',
      type: 'HTTP',
      url: 'https://secret-receiver.example/hook',
      telegramChatId: null,
      description: null,
      enabled: true,
      disabledReason: null,
      disabledAt: null,
      deadLetters: 2,
      retrying: 0,
      lastError: 'HTTP 500',
      lastFailedAt: now,
    },
  ],
  failingEndpointCount: 1,
  needsAttentionCount: 1,
};
/** Nothing sent, nothing wrong. */
const quiet = {
  ...stats,
  totals: { succeeded: 0, failed: 0, pending: 0, retrying: 0 },
  latencyMs: null,
  buckets: [],
  failingEndpoints: [],
  failingEndpointCount: 0,
  needsAttentionCount: 0,
};
const answers: [RegExp, unknown][] = [
  [/^\/v1\/stats\?/, stats],
  [/^\/v1\/events\/evt1\/attempts$/, { data: [] }],
  [/^\/v1\/events\/evt1$/, { ...event, deliveries: [delivery] }],
  [/^\/v1\/events\/evt2\/attempts$/, { data: [] }],
  [/^\/v1\/events\/evt2$/, { ...event, id: 'evt2', deliveries: [waiting] }],
  [/^\/v1\/events\/evt2\/endpoints\/ep1\/retry$/, waiting],
  [
    /^\/v1\/events\?/,
    { data: [{ ...event, deliveryCounts: counts }], nextCursor: null },
  ],
  [
    /^\/v1\/endpoints\/ep1\/deliveries\?/,
    {
      data: [
        {
          ...delivery,
          eventId: 'evt1',
          eventType: 'secret.order',
          hasNewerDelivery: false,
        },
      ],
      nextCursor: null,
    },
  ],
  [/^\/v1\/endpoints\/ep1$/, endpoint],
  [/^\/v1\/endpoints\/ep1\/test$/, { ...event, deliveries: [] }],
  [/^\/v1\/endpoints\/ep1\/replay$/, { replayed: 0, nextCursor: null }],
  // An endpoint that nothing was sent to yet.
  [/^\/v1\/endpoints\/ep2$/, { ...endpoint, id: 'ep2' }],
  [/^\/v1\/endpoints\/ep2\/deliveries\?/, { data: [], nextCursor: null }],
  [/^\/v1\/endpoints\?/, { data: [endpoint], nextCursor: null }],
  [/^\/v1\/endpoints$/, { ...endpoint, secret: SIGNING_SECRET }],
  [/^\/v1\/endpoints\/ep1\/secret$/, { secret: SIGNING_SECRET }],
  [
    /^\/v1\/endpoints\/ep1\/secret\/rotate$/,
    { secret: SIGNING_SECRET, previousSecretValidUntil: now },
  ],
];

const calls: string[] = [];
/** What the API was asked to change, or for a secret. */
const changes = () =>
  calls.filter((call) => !call.startsWith('GET ') || call.endsWith('/secret'));
/** While a test sets this, the API refuses every change with these messages. */
let refusal: string[] | undefined;
/** While a test sets this, the API takes this many milliseconds to answer. */
let delay = 0;
/** While a test sets these, the API answers GETs of these paths with them. */
let instead: [RegExp, number, unknown][] = [];
const api = createServer((req, res) => {
  calls.push(`${req.method} ${req.url}`);
  setTimeout(() => answer(req, res), delay);
});

function answer(req: IncomingMessage, res: ServerResponse) {
  if (refusal && req.method !== 'GET') {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: refusal }));
    return;
  }
  if (req.method === 'DELETE') {
    res.writeHead(204).end();
    return;
  }
  const other = instead.find(([path]) => path.test(req.url ?? ''));
  if (other && req.method === 'GET') {
    res.writeHead(other[1], { 'content-type': 'application/json' });
    res.end(JSON.stringify(other[2]));
    return;
  }
  const found = answers.find(([path]) => path.test(req.url ?? ''));
  res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(found ? found[1] : { message: 'Not found' }));
}

async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return (server.address() as AddressInfo).port;
}

// ---- the dashboard under test ------------------------------------------------

/** `next start` of the built app with these settings, on a free port. */
async function startDashboard(settings: Record<string, string>) {
  const probe = createServer();
  const port = await listen(probe);
  probe.close();
  const next = spawn(
    process.execPath,
    [
      'node_modules/next/dist/bin/next',
      'start',
      '-H',
      '127.0.0.1',
      '-p',
      `${port}`,
    ],
    {
      cwd: new URL('..', import.meta.url),
      env: {
        ...process.env,
        NEXT_TELEMETRY_DISABLED: '1',
        HOOKRELAY_API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
        HOOKRELAY_API_KEY: 'test-key',
        HOOKRELAY_API_KEY_FILE: '',
        // Set, even when empty, so that a .env.local can't fill them in.
        DASHBOARD_PASSWORD: '',
        DASHBOARD_LOGIN: '',
        ...settings,
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (!(await fetch(`${url}/favicon.ico`).catch(() => null))) {
    assert.ok(Date.now() < deadline && next.exitCode === null, 'next started');
    await sleep(100);
  }
  return { url, stop: () => next.kill() };
}

// ---- acting like a browser ---------------------------------------------------

const unescape = (text: string) =>
  text
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&amp;', '&');

/** The hidden fields of the form on `page` that has this button. */
function formWith(page: string, button: string): [string, string][] {
  const form = (page.match(/<form\b[\s\S]*?<\/form>/g) ?? []).find((html) =>
    html.includes(`>${button}</button>`),
  );
  assert.ok(form, `a form with the button "${button}"`);
  return [
    ...form.matchAll(
      /<input type="hidden" name="([^"]*)"(?: value="([^"]*)")?/g,
    ),
  ].map(([, name, value]) => [name, unescape(value ?? '')]);
}

const get = async (url: string, headers: Record<string, string> = {}) => {
  const response = await fetch(url, { headers, redirect: 'manual' });
  return { response, body: await response.text() };
};

/** Submits a form as a browser without JavaScript does: a plain POST. */
async function post(
  url: string,
  fields: [string, string][],
  headers: Record<string, string> = {},
) {
  const form = new FormData();
  for (const [name, value] of fields) form.append(name, value);
  const response = await fetch(url, {
    method: 'POST',
    body: form,
    headers: { origin: new URL(url).origin, ...headers },
    redirect: 'manual',
  });
  return { response, body: await response.text() };
}

async function logIn(
  base: string,
  password: string,
  headers: Record<string, string> = {},
) {
  const { body } = await get(`${base}/login`);
  const fields = formWith(body, 'Log in');
  return post(`${base}/login`, [...fields, ['password', password]], headers);
}

/**
 * Submits a form as the page's script does: the action's id in a header, and as
 * the body its arguments the way React writes them. The form's fields come
 * first, under a prefix; then the bound arguments, with "$K1" for the form.
 */
function postAsScript(
  url: string,
  fields: [string, string][],
  headers: Record<string, string> = {},
) {
  const [, action] = fields.find(([name]) => name.endsWith(':0'))!;
  const [, bound] = fields.find(([name]) => name.endsWith(':1'))!;
  const body = new FormData();
  for (const [name, value] of fields) {
    if (!name.startsWith('$ACTION')) body.append(`_1_${name}`, value);
  }
  body.append('0', JSON.stringify([...JSON.parse(bound), '$K1']));
  return fetch(url, {
    method: 'POST',
    headers: {
      origin: new URL(url).origin,
      accept: 'text/x-component',
      'next-action': JSON.parse(action).id,
      ...headers,
    },
    body,
    redirect: 'manual',
  });
}

/** The `Set-Cookie` line of the session cookie, if the response has one. */
const sessionCookie = (response: Response) =>
  response.headers.getSetCookie().find((line) => line.startsWith(`${COOKIE}=`));

/** Every way Next says "go to `path`". */
function leadsTo(
  { response, body }: Awaited<ReturnType<typeof get>>,
  path: string,
) {
  const { status, headers } = response;
  return (
    ([303, 307].includes(status) && headers.get('location') === path) ||
    headers.get('x-action-redirect')?.startsWith(`${path};`) === true ||
    // A page or an RSC request that had started to answer already.
    body.includes(`NEXT_REDIRECT;replace;${path};307;`)
  );
}

const leadsToLogin = (answer: Awaited<ReturnType<typeof get>>) =>
  leadsTo(answer, '/login');

/** A page load and the RSC request a click on a link makes. */
async function assertShowsNothing(url: string, cookie?: string) {
  const session: Record<string, string> = cookie ? { cookie } : {};
  const page = await get(url, session);
  const rsc = await fetch(url, { headers: { RSC: '1', ...session } });
  for (const answer of [page, { response: rsc, body: await rsc.text() }]) {
    assert.doesNotMatch(answer.body, DATA, url);
    assert.ok(leadsToLogin(answer), `${url} → /login`);
  }
}

// ---- the tests ---------------------------------------------------------------

describe('the dashboard with a password', () => {
  let dashboard: Awaited<ReturnType<typeof startDashboard>>;
  let base: string;
  let cookie: string;

  before(async () => {
    await listen(api);
    dashboard = await startDashboard({ DASHBOARD_PASSWORD: PASSWORD });
    base = dashboard.url;
  });
  after(() => {
    api.close(); // first: if the dashboard never started, the run must still end
    dashboard?.stop();
  });
  beforeEach(() => {
    calls.length = 0;
  });

  it('shows the data after the right password', async () => {
    const { response } = await logIn(base, PASSWORD);
    assert.equal(response.status, 303);
    // To the start page, whatever that shows.
    assert.equal(response.headers.get('location'), '/');
    cookie = sessionCookie(response)!.split(';')[0];
    // The login page sends someone who is logged in there too.
    assert.ok(leadsTo(await get(`${base}/login`, { cookie }), '/'));

    for (const path of PAGES) {
      const { response: page, body } = await get(base + path, { cookie });
      assert.equal(page.status, 200, path);
      assert.match(body, DATA, path);
      assert.match(body, />Log out<\/button>/, path);
    }
    const form = await get(base + FORM_PAGE, { cookie });
    assert.equal(form.response.status, 200);
    assert.match(form.body, />Create endpoint<\/button>/);
  });

  it('sends each page whole, so it can be read without JavaScript', async () => {
    // Slow enough that a loading screen (app/loading.tsx) would be sent first,
    // and the page after it in a hidden block that only a script reveals.
    delay = 100;
    try {
      for (const path of [...PAGES, FORM_PAGE]) {
        const { body } = await get(base + path, { cookie });
        const main = body.slice(body.indexOf('<main'), body.indexOf('</main>'));
        assert.match(main, /<h1/, path);
      }
    } finally {
      delay = 0;
    }
  });

  it('folds the signing secret away once there are deliveries, but never an answer', async () => {
    const isOpen = (page: string) => {
      const tag = page.match(
        /<details class="panel"[^>]*>(?=<summary><h2>Signing secret)/,
      );
      assert.ok(tag, 'the box with the signing secret');
      return tag[0].includes(' open');
    };
    const used = (await get(`${base}/endpoints/ep1`, { cookie })).body;
    const unused = (await get(`${base}/endpoints/ep2`, { cookie })).body;
    assert.equal(isOpen(used), false);
    assert.equal(isOpen(unused), true);
    // Without JavaScript the answer to "Show secret" is a whole new page.
    const answer = await post(
      `${base}/endpoints/ep1`,
      formWith(used, 'Show secret'),
      { cookie },
    );
    assert.match(answer.body, /SECRET-PAYLOAD-KEY/);
    assert.equal(isOpen(answer.body), true);
  });

  // The container's health check has no session.
  it('answers /health to anyone, without asking the API', async () => {
    const { response, body } = await get(`${base}/health`);
    assert.equal(response.status, 200);
    assert.equal(body, 'ok');
    assert.equal(calls.length, 0);
  });

  // While nobody is logged in, the links would only lead back to the login page.
  it('shows the navigation only to someone who can use it', async () => {
    const loggedOut = await get(`${base}/login`);
    assert.doesNotMatch(loggedOut.body, /<nav\b/);
    const loggedIn = await get(`${base}/events`, { cookie });
    assert.match(loggedIn.body, /<nav aria-label="Main">/);
    assert.match(
      loggedIn.body,
      /<a class="overview-link" href="\/">Overview<\/a>/,
    );
    assert.match(loggedIn.body, /<a class="brand" href="\/">/);
  });

  // The page an interviewer sees first: the answer in words, what needs a
  // person with a link to where it can be done, then the numbers.
  it('answers first, in words, on the overview', async () => {
    const { body } = await get(`${base}/`, { cookie });
    assert.match(body, /<h1[^>]*>1 endpoint needs your attention\.<\/h1>/);
    assert.match(body, /href="\/endpoints\/ep1\?status=FAILED"/);
    const ranges = /<nav [^>]*aria-label="Time range">(.*?)<\/nav>/.exec(body);
    assert.match(ranges![1], /<a aria-current="page"[^>]*>24 hours<\/a>/);
    assert.deepEqual(calls, ['GET /v1/stats?hours=24']);

    calls.length = 0;
    await get(`${base}/?hours=1`, { cookie });
    assert.deepEqual(calls, ['GET /v1/stats?hours=1']);
  });

  // Both of the API's reasons for a 503, in its own words. A shorter range
  // only helps with the first.
  it('shows why there are no numbers, and offers what helps', async () => {
    const tooLong =
      'Counting the deliveries took too long; ask for fewer hours (a smaller ?hours=)';
    const tooMany =
      'Too many statistics are being computed; try again in a moment';
    try {
      instead = [[/^\/v1\/stats/, 503, { message: tooLong }]];
      const slow = (await get(`${base}/?hours=168`, { cookie })).body;
      assert.match(slow, /<h1[^>]*>No numbers right now\.<\/h1>/);
      assert.ok(slow.includes(tooLong));
      assert.match(slow, /<a[^>]*href="\/"[^>]*>Show the last 24 hours/);
      assert.doesNotMatch(slow, /<dt>/); // no numbers, old or zero

      instead = [[/^\/v1\/stats/, 503, { message: tooMany }]];
      const busy = (await get(`${base}/?hours=168`, { cookie })).body;
      assert.ok(busy.includes(tooMany));
      assert.doesNotMatch(busy, /Show the last/);
    } finally {
      instead = [];
    }
  });

  // Without JavaScript nothing refreshes, so the page must not say it does.
  it('claims to update itself only where a script runs', async () => {
    const { body } = await get(`${base}/`, { cookie });
    const main = body.slice(body.indexOf('<main'), body.indexOf('</main>'));
    assert.match(main, /As of \d\d:\d\d UTC/);
    assert.doesNotMatch(main, /every minute/);
    assert.match(main, /<noscript>[^<]*Reload the page/);
  });

  it('gives an application without endpoints a first step, not zeros', async () => {
    instead = [
      [/^\/v1\/stats/, 200, quiet],
      [/^\/v1\/endpoints\?/, 200, { data: [], nextCursor: null }],
    ];
    try {
      const { body } = await get(`${base}/`, { cookie });
      assert.match(
        body,
        /href="\/endpoints\/new"[^>]*>Create your first endpoint</,
      );
      assert.doesNotMatch(body, /<dt>/);
    } finally {
      instead = [];
    }
  });

  it('says that nothing was sent, without a page of zeros', async () => {
    instead = [[/^\/v1\/stats/, 200, quiet]];
    try {
      const { body } = await get(`${base}/`, { cookie });
      assert.match(
        body,
        /<h1[^>]*>Nothing was sent in the last 24 hours\.<\/h1>/,
      );
      assert.doesNotMatch(body, /<dt>|<svg/);
      assert.doesNotMatch(body, /Create your first endpoint/);
    } finally {
      instead = [];
    }
  });

  // The browser asks for it before anyone has logged in.
  it('has a favicon, served without a session', async () => {
    const { body } = await get(`${base}/login`);
    const href = /<link rel="icon" href="(\/icon\.svg[^"]*)"/.exec(body)?.[1];
    assert.ok(href, 'the page names the icon');
    const icon = await get(base + unescape(href));
    assert.equal(icon.response.status, 200);
    assert.match(icon.response.headers.get('content-type')!, /image\/svg/);
    assert.deepEqual(calls, []);
  });

  // "all" in the list is every type but one, so the page says which.
  it('says what “all” leaves out, under a list that says “all”', async () => {
    const note = /“all” leaves out <code>hookrelay\.endpoint\.disabled<\/code>/;
    const all = (await get(`${base}/endpoints`, { cookie })).body;
    assert.match(all, note);

    const named = { ...endpoint, eventTypes: ['order.paid'] };
    instead = [
      [/^\/v1\/endpoints\?/, 200, { data: [named], nextCursor: null }],
    ];
    try {
      const { body } = await get(`${base}/endpoints`, { cookie });
      assert.match(body, /order\.paid/);
      assert.doesNotMatch(body, note);
    } finally {
      instead = [];
    }
  });

  // An event of Hookrelay's own, sent by hand, would be a made-up outage notice.
  it('never suggests sending one of Hookrelay’s own events yourself', async () => {
    const nextSteps = async (eventTypes: string[]) => {
      instead = [
        [/^\/v1\/endpoints\/ep2$/, 200, { ...endpoint, id: 'ep2', eventTypes }],
      ];
      const { body } = await get(`${base}/endpoints/ep2`, { cookie });
      return /<section[^>]*aria-labelledby="next-steps">.*?<\/section>/s.exec(
        body,
      )![0];
    };
    try {
      const notice = await nextSteps(['hookrelay.endpoint.disabled']);
      assert.match(notice, /Send test event/);
      assert.doesNotMatch(notice, /POST \/v1\/events/);
      assert.match(notice, /when Hookrelay disables another of your endpoints/);

      const both = await nextSteps([
        'hookrelay.endpoint.disabled',
        'order.paid',
      ]);
      assert.match(both, /such as order\.paid,/);
      assert.match(both, /POST \/v1\/events/);

      const everything = await nextSteps([]);
      assert.match(everything, /POST \/v1\/events/);
    } finally {
      instead = [];
    }
  });

  // A `td` with `display: flex` is no table cell any more, so its row's border
  // doesn't line up: the badges sit in a box inside the cell instead.
  it('keeps the cells of the events table as table cells', async () => {
    const { body } = await get(`${base}/events`, { cookie });
    assert.match(body, /<td><div class="badges">/);
  });

  it('gives a browser without a session nothing, and asks the API nothing', async () => {
    for (const path of [...PAGES, FORM_PAGE]) {
      await assertShowsNothing(base + path);
    }
    assert.deepEqual(calls, []);
  });

  it('does the same for an expired cookie and for a forged one', async () => {
    const key = await deriveSessionKey(PASSWORD);
    const expired = createSessionToken(
      key,
      Date.now() - SESSION_LIFETIME_MS - 1,
    );
    const forged = createSessionToken(
      await deriveSessionKey('not-the-password'),
      Date.now(),
    );
    for (const token of [expired, forged]) {
      await assertShowsNothing(`${base}/events`, `${COOKIE}=${token}`);
    }
    assert.deepEqual(calls, []);
  });

  it('runs no Server Action without a session, however it is posted', async () => {
    const page = async (path: string) =>
      (await get(base + path, { cookie })).body;
    const event = await page('/events/evt1');
    const list = await page('/endpoints');
    const detail = await page('/endpoints/ep1');
    const edit = await page('/endpoints/ep1/edit');
    const create = await page(FORM_PAGE);
    const later = await page('/events/evt2');
    // Retry now is for a delivery that is waiting, Replay for the rest.
    assert.ok(!event.includes('>Retry now</button>'));
    assert.ok(!later.includes('>Replay</button>'));
    const forms: [string, [string, string][]][] = [
      ['/events/evt1', formWith(event, 'Replay failed deliveries')],
      ['/events/evt1', formWith(event, 'Replay')],
      ['/endpoints', formWith(list, 'Disable')],
      [
        FORM_PAGE,
        [
          ...formWith(create, 'Create endpoint'),
          ['type', 'HTTP'],
          ['url', 'https://example.com/'],
        ],
      ],
      [
        '/endpoints/ep1/edit',
        [
          ...formWith(edit, 'Save changes'),
          ['url', 'https://changed.example/'],
        ],
      ],
      ['/endpoints/ep1/edit', formWith(edit, 'Delete this endpoint')],
      ['/endpoints/ep1', formWith(detail, 'Show secret')],
      ['/endpoints/ep1', formWith(detail, 'Rotate secret')],
      ['/endpoints/ep1', formWith(detail, 'Send test event')],
      ['/events/evt2', formWith(later, 'Retry now')],
      [
        '/endpoints/ep1',
        [...formWith(detail, 'Replay missed events'), ['range', 'hour']],
      ],
    ];
    calls.length = 0;

    // Two ways in: as a browser without JavaScript posts a form, and as the
    // page's script calls it, with the action's id in a header.
    for (const [path, fields] of forms) {
      assert.ok(leadsToLogin(await post(base + path, fields)), path);
      const response = await postAsScript(base + path, fields);
      const answer = { response, body: await response.text() };
      assert.ok(leadsToLogin(answer), path);
      assert.doesNotMatch(answer.body, DATA);
    }
    assert.deepEqual(calls, []);

    // The same posts with a session do reach the API, so the silence above is
    // the login's doing.
    for (const [path, fields] of forms) {
      await post(base + path, fields, { cookie });
      await (await postAsScript(base + path, fields, { cookie })).text();
    }
    const twice = (call: string) => [call, call];
    assert.deepEqual(changes(), [
      ...twice('POST /v1/events/evt1/replay'),
      ...twice('POST /v1/events/evt1/endpoints/ep1/replay'),
      ...twice('PATCH /v1/endpoints/ep1'),
      ...twice('POST /v1/endpoints'),
      ...twice('PATCH /v1/endpoints/ep1'),
      ...twice('DELETE /v1/endpoints/ep1'),
      ...twice('GET /v1/endpoints/ep1/secret'),
      ...twice('POST /v1/endpoints/ep1/secret/rotate'),
      ...twice('POST /v1/endpoints/ep1/test'),
      ...twice('POST /v1/events/evt2/endpoints/ep1/retry'),
      ...twice('POST /v1/endpoints/ep1/replay'),
    ]);
  });

  it('gives back what was typed when the API refuses, but never the bot token', async () => {
    const create = (await get(base + FORM_PAGE, { cookie })).body;
    const fields: [string, string][] = [
      ...formWith(create, 'Create endpoint'),
      ['type', 'TELEGRAM'],
      ['telegram.botToken', '123456789:SECRET-BOT-TOKEN-abcdefghij'],
      ['telegram.chatId', 'not-a-chat'],
      ['description', 'Typed description'],
    ];
    refusal = ['telegram.chatId must be a numeric chat ID or @channelusername'];
    try {
      const plain = await post(base + FORM_PAGE, fields, { cookie });
      const script = await postAsScript(base + FORM_PAGE, fields, { cookie });
      for (const body of [plain.body, await script.text()]) {
        assert.match(body, /telegram\.chatId must be a numeric chat ID/);
        assert.match(body, /not-a-chat/);
        assert.match(body, /Typed description/);
        assert.doesNotMatch(body, /SECRET-BOT-TOKEN/);
      }
    } finally {
      refusal = undefined;
    }
  });

  it('refuses a wrong password, and says so', async () => {
    const { response, body } = await logIn(base, 'wrong-horse-battery');
    assert.equal(response.status, 200);
    assert.match(body, /Wrong password\./);
    assert.doesNotMatch(body, /wrong-horse-battery/);
    assert.equal(sessionCookie(response), undefined);
  });

  it('sets an HttpOnly, SameSite=Lax cookie, Secure only over HTTPS', async () => {
    const overHttp = sessionCookie((await logIn(base, PASSWORD)).response)!;
    assert.match(overHttp, /; HttpOnly/i);
    assert.match(overHttp, /; SameSite=lax/i);
    assert.match(overHttp, /; Max-Age=43200/i);
    assert.doesNotMatch(overHttp, /; Secure/i);

    const overHttps: Record<string, string>[] = [
      { origin: base.replace('http:', 'https:') },
      { 'x-forwarded-proto': 'https' },
    ];
    for (const headers of overHttps) {
      const { response } = await logIn(base, PASSWORD, headers);
      assert.match(sessionCookie(response)!, /; Secure/i);
    }
  });

  it('logs out by taking the cookie back', async () => {
    const page = (await get(`${base}/events`, { cookie })).body;
    const answer = await post(`${base}/events`, formWith(page, 'Log out'), {
      cookie,
    });
    assert.ok(leadsToLogin(answer));
    assert.match(
      sessionCookie(answer.response)!,
      /^hookrelay_session=;.*Expires=Thu, 01 Jan 1970/i,
    );
  });

  it('looks at one wrong password at a time, wherever it is posted', async () => {
    const fields = formWith((await get(`${base}/login`)).body, 'Log in');
    const wrong: [string, string][] = [...fields, ['password', 'x'.repeat(20)]];
    const started = Date.now();
    await Promise.all([
      post(`${base}/login`, wrong),
      post(`${base}/events`, wrong),
    ]);
    assert.ok(Date.now() - started >= 2000, 'one after the other, 1 s each');
  });

  it('shows only what to set while there is no password', async () => {
    // The first `docker compose --profile app up`: no password, and no key.
    const unset = await startDashboard({ HOOKRELAY_API_KEY: '' });
    try {
      await assertShowsNothing(`${unset.url}/events`, cookie);
      const { body } = await get(`${unset.url}/login`);
      assert.match(body, /DASHBOARD_PASSWORD is not set/);
      assert.match(body, /HOOKRELAY_API_KEY/); // both at once
      assert.doesNotMatch(body, DATA);
      assert.doesNotMatch(body, /<input[^>]*type="password"/);
      assert.deepEqual(calls, []);
    } finally {
      unset.stop();
    }
  });

  it('asks for nothing with DASHBOARD_LOGIN=off', async () => {
    const open = await startDashboard({ DASHBOARD_LOGIN: 'off' });
    try {
      const { response, body } = await get(`${open.url}/events`);
      assert.equal(response.status, 200);
      assert.match(body, DATA);
      assert.doesNotMatch(body, />Log out<\/button>/);
      assert.match(body, /<nav aria-label="Main">/);
      assert.ok(!leadsToLogin(await get(`${open.url}/events/evt1`)));
    } finally {
      open.stop();
    }
  });
});
