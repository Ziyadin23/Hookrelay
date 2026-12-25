import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { newRequest, request, sendsToLogin } from '../test/fake-next.ts';
import {
  createSessionToken,
  deriveSessionKey,
  SESSION_LIFETIME_MS,
} from './session-token.ts';
import {
  endSession,
  loginStatus,
  requireSession,
  startSession,
} from './session.ts';

const PASSWORD = 'correct-horse-battery';
const COOKIE = 'hookrelay_session';

beforeEach(() => {
  delete process.env.DASHBOARD_LOGIN;
  process.env.DASHBOARD_PASSWORD = PASSWORD;
  newRequest();
});

// scrypt is slow on purpose, so each key is made once for all the tests.
const currentKey = deriveSessionKey(PASSWORD);
const oldKey = deriveSessionKey('the-old-password-1');

/** A request that brings a cookie signed at `signedAt` with `key`. */
async function bringCookie(signedAt = Date.now(), key = currentKey) {
  const value = createSessionToken(await key, signedAt);
  request.cookies.set(COOKIE, { value });
}

describe('loginStatus', () => {
  it("is 'out' without a cookie", async () => {
    assert.equal(await loginStatus(), 'out');
    await assert.rejects(requireSession(), sendsToLogin);
  });

  it("is 'in' with a good cookie", async () => {
    await bringCookie();
    assert.equal(await loginStatus(), 'in');
    await requireSession();
  });

  it("is 'out' with an expired cookie", async () => {
    await bringCookie(Date.now() - SESSION_LIFETIME_MS - 1);
    assert.equal(await loginStatus(), 'out');
    await assert.rejects(requireSession(), sendsToLogin);
  });

  it("is 'out' with a cookie from before the password changed", async () => {
    await bringCookie(Date.now(), oldKey);
    assert.equal(await loginStatus(), 'out');
  });

  it("is 'off' when the login is switched off, cookie or not", async () => {
    process.env.DASHBOARD_LOGIN = 'off';
    assert.equal(await loginStatus(), 'off');
    await requireSession();
  });

  it("is 'out' while the login isn't set up, whatever the cookie says", async () => {
    await bringCookie();
    for (const [password, setting] of [
      ['', undefined],
      ['short', undefined],
      [PASSWORD, 'no'],
    ]) {
      process.env.DASHBOARD_PASSWORD = password;
      process.env.DASHBOARD_LOGIN = setting ?? '';
      assert.equal(await loginStatus(), 'out', `${password} ${setting}`);
      await assert.rejects(requireSession(), sendsToLogin);
    }
  });
});

describe('startSession', () => {
  const cookieAfterLogin = async (headers: Record<string, string>) => {
    newRequest(headers);
    await startSession(PASSWORD);
    const cookie = request.cookies.get(COOKIE);
    assert.ok(cookie);
    return cookie;
  };

  it('sets a cookie that logs in, kept from scripts and other sites', async () => {
    const cookie = await cookieAfterLogin({ origin: 'http://localhost:3001' });

    assert.equal(cookie.httpOnly, true);
    assert.equal(cookie.sameSite, 'lax');
    assert.equal(cookie.path, '/');
    assert.equal(cookie.maxAge, 12 * 60 * 60);
    assert.equal(await loginStatus(), 'in');
  });

  it('leaves Secure off over plain http, so localhost keeps the cookie', async () => {
    const overHttp: Record<string, string>[] = [
      { origin: 'http://localhost:3001' },
      // What Next itself puts there for a request it got over http.
      { origin: 'http://localhost:3001', 'x-forwarded-proto': 'http' },
      {},
    ];
    for (const headers of overHttp) {
      const cookie = await cookieAfterLogin(headers);
      assert.equal(cookie.secure, false, JSON.stringify(headers));
    }
  });

  it('sets Secure when the browser came over https', async () => {
    const overHttps: Record<string, string>[] = [
      { origin: 'https://hooks.example.com' },
      // A proxy that ends TLS says how the request reached it.
      { 'x-forwarded-proto': 'https' },
      { 'x-forwarded-proto': 'https, http' },
      // ... and the browser's own word counts even if the proxy says nothing.
      { origin: 'https://hooks.example.com', 'x-forwarded-proto': 'http' },
    ];
    for (const headers of overHttps) {
      const cookie = await cookieAfterLogin(headers);
      assert.equal(cookie.secure, true, JSON.stringify(headers));
    }
  });
});

describe('endSession', () => {
  it('removes the cookie', async () => {
    await bringCookie();
    await endSession();
    assert.equal(request.cookies.size, 0);
    assert.equal(await loginStatus(), 'out');
  });
});
