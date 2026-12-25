import 'server-only';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { readLoginConfig } from './login-config.ts';
import {
  createSessionToken,
  deriveSessionKey,
  isValidSessionToken,
  SESSION_LIFETIME_MS,
} from './session-token.ts';

const COOKIE = 'hookrelay_session';

// scrypt is slow on purpose, so the key is made once per process, not on every
// request. (Remembered by password, as the tests use more than one.)
let derived: { password: string; key: Promise<Buffer> } | undefined;

function keyFor(password: string): Promise<Buffer> {
  if (derived?.password !== password) {
    derived = { password, key: deriveSessionKey(password) };
  }
  return derived.key;
}

/**
 * Who is asking? `off`: there is no login. `in`: a session that is still good.
 * `out`: anyone else, and everyone while the login isn't set up.
 */
export async function loginStatus(): Promise<'off' | 'in' | 'out'> {
  // Read the cookie first, whatever the settings: it makes Next build a page
  // that asks this at request time, never at build time with the build's
  // settings baked in.
  const token = (await cookies()).get(COOKIE)?.value;
  const login = readLoginConfig(process.env);
  if (login.state === 'off') return 'off';
  if (login.state === 'setup' || !token) return 'out';
  const key = await keyFor(login.password);
  return isValidSessionToken(token, key, Date.now()) ? 'in' : 'out';
}

/**
 * The check in front of every call to the API (lib/api.ts): without a session,
 * to the login page. redirect() does that by throwing, so whatever catches
 * errors around an API call has to let it pass.
 */
export async function requireSession(): Promise<void> {
  if ((await loginStatus()) === 'out') redirect('/login');
}

// `Secure` tells the browser to send the cookie over HTTPS only. It is set when
// the browser came over HTTPS. The Origin header it sends with a form says so,
// even behind a proxy that ends TLS; such a proxy usually says so too, in
// X-Forwarded-Proto. On plain http://localhost neither says https. That matters:
// some browsers drop a Secure cookie that comes over http, and the login would
// not stick.
function cameOverHttps(request: Headers): boolean {
  const origin = request.get('origin') ?? '';
  const proto = request.get('x-forwarded-proto')?.split(',')[0].trim();
  return origin.startsWith('https://') || proto === 'https';
}

/** Hands the browser a new session. Only after its password was checked. */
export async function startSession(password: string): Promise<void> {
  const token = createSessionToken(await keyFor(password), Date.now());
  const secure = cameOverHttps(await headers());
  (await cookies()).set(COOKIE, token, {
    httpOnly: true, // scripts in the page can't read it
    sameSite: 'lax', // not sent with a form posted from another site
    secure,
    maxAge: SESSION_LIFETIME_MS / 1000,
    path: '/',
  });
}

/**
 * Logs this browser out. Nothing is stored on the server, so deleting the
 * cookie is all there is to do: a copy of it works until it expires.
 */
export async function endSession(): Promise<void> {
  (await cookies()).delete(COOKIE);
}
