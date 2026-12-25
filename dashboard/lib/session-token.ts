/** Pure (node:crypto only, no Next) so it is unit-testable with node --test. */

import { createHash, createHmac, scrypt, timingSafeEqual } from 'node:crypto';

export const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;

/**
 * The key that signs session cookies, made from the password, so there is no
 * second secret to set and a new password ends every session.
 *
 * scrypt is slow and needs memory on purpose: someone who steals a cookie can
 * only try passwords against its signature this slowly. The settings are one of
 * OWASP's for scrypt (N = 2^15, r = 8, p = 3; about 0.3 s on a laptop). The
 * salt is fixed because the key must be the same after a restart.
 */
export function deriveSessionKey(password: string): Promise<Buffer> {
  const options = {
    N: 2 ** 15,
    r: 8,
    p: 3,
    maxmem: 64 * 1024 * 1024, // the default 32 MiB is just too little for this N
  };
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      'hookrelay-dashboard-session',
      32,
      options,
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

function sign(expiresAt: string, key: Buffer): string {
  return createHmac('sha256', key).update(expiresAt).digest('base64url');
}

/** `<expiry in ms>.<HMAC of it>`: all there is of a session. Nothing is stored. */
export function createSessionToken(key: Buffer, now: number): string {
  const expiresAt = String(now + SESSION_LIFETIME_MS);
  return `${expiresAt}.${sign(expiresAt, key)}`;
}

/** Was this token signed with this key, and has it not expired yet? */
export function isValidSessionToken(
  token: string,
  key: Buffer,
  now: number,
): boolean {
  const [expiresAt, signature, ...rest] = token.split('.');
  if (signature === undefined || rest.length > 0) return false;
  // Only digits, which is all createSessionToken writes: Number() would also
  // take "Infinity" or "1e99".
  if (!/^\d+$/.test(expiresAt)) return false;
  // timingSafeEqual takes the same time however much of the signature matched,
  // so it can't be guessed one character at a time. It needs equal lengths.
  const given = Buffer.from(signature);
  const expected = Buffer.from(sign(expiresAt, key));
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected) && Number(expiresAt) > now;
}

/**
 * Is this the password? Both are hashed first, so that timingSafeEqual always
 * gets two equal lengths, and neither the text nor the length leaks by timing.
 */
export function samePassword(submitted: string, password: string): boolean {
  const hash = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(hash(submitted), hash(password));
}
