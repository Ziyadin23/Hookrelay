import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import {
  createSessionToken,
  deriveSessionKey,
  isValidSessionToken,
  samePassword,
  SESSION_LIFETIME_MS,
} from './session-token.ts';

const PASSWORD = 'correct-horse-battery';
const NOW = Date.parse('2026-12-25T12:00:00Z');

let key: Buffer;
before(async () => {
  key = await deriveSessionKey(PASSWORD);
});

const valid = (token: string, at = NOW) => isValidSessionToken(token, key, at);

describe('the session token', () => {
  it('is an expiry time 12 hours ahead and a signature over it', () => {
    const token = createSessionToken(key, NOW);
    const [expiresAt, signature] = token.split('.');

    assert.equal(SESSION_LIFETIME_MS, 12 * 60 * 60 * 1000);
    assert.equal(Number(expiresAt), NOW + SESSION_LIFETIME_MS);
    assert.match(signature, /^[A-Za-z0-9_-]{43}$/); // SHA-256 in base64url
    assert.ok(valid(token));
  });

  it('is good until the expiry time, not after', () => {
    const token = createSessionToken(key, NOW);
    assert.ok(valid(token, NOW + SESSION_LIFETIME_MS - 1));
    assert.ok(!valid(token, NOW + SESSION_LIFETIME_MS));
    assert.ok(!valid(token, NOW + SESSION_LIFETIME_MS + 1));
  });

  it('refuses a changed expiry time', () => {
    const [expiresAt, signature] = createSessionToken(key, NOW).split('.');
    const later = Number(expiresAt) + 60_000;
    assert.ok(!valid(`${later}.${signature}`));
    assert.ok(!valid(`${expiresAt}0.${signature}`));
  });

  it('refuses a changed signature', () => {
    const token = createSessionToken(key, NOW);
    const last = token.at(-1);
    for (const tampered of [
      token.slice(0, -1), // shorter
      `${token}A`, // longer
      `${token}=`, // padding that would decode to the same bytes
      token.slice(0, -1) + (last === 'A' ? 'B' : 'A'),
      token.split('.')[0] + '.',
    ]) {
      assert.ok(!valid(tampered), tampered);
    }
  });

  it('refuses a token made with another password', async () => {
    const other = await deriveSessionKey(`${PASSWORD}!`);
    assert.ok(!valid(createSessionToken(other, NOW)));
  });

  it('refuses anything that is not a token', () => {
    const [expiresAt, signature] = createSessionToken(key, NOW).split('.');
    for (const garbage of [
      '',
      '.',
      'garbage',
      expiresAt,
      signature,
      `.${signature}`,
      `${expiresAt}.`,
      `${expiresAt}.${signature}.${signature}`,
      `Infinity.${signature}`,
      `1e99.${signature}`,
      `${expiresAt}.ñññ`,
    ]) {
      assert.ok(!valid(garbage), JSON.stringify(garbage));
    }
  });

  it('takes a key that is slow to make from the same password every time', async () => {
    const again = await deriveSessionKey(PASSWORD);
    assert.deepEqual(again, key);
    assert.equal(key.length, 32);
  });
});

describe('samePassword', () => {
  it('is true only for the exact password', () => {
    assert.ok(samePassword(PASSWORD, PASSWORD));
    for (const wrong of [
      '',
      'correct',
      `${PASSWORD} `,
      PASSWORD.toUpperCase(),
      'x'.repeat(100_000),
    ]) {
      assert.ok(!samePassword(wrong, PASSWORD), wrong.slice(0, 30));
    }
  });
});
