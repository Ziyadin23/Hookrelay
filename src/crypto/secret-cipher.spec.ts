import { randomBytes } from 'node:crypto';
import { SecretCipher } from './secret-cipher.js';
import { SecretDecryptionError } from './secret-box.js';

const CURRENT = randomBytes(32).toString('base64');
const PREVIOUS = randomBytes(32).toString('base64');
const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const APPLICATION = 'app_1';

describe('SecretCipher', () => {
  const cipher = new SecretCipher(CURRENT, PREVIOUS);
  /** What a process running before the key change wrote. */
  const fromBefore = new SecretCipher(PREVIOUS).encrypt(SECRET, APPLICATION);

  it('encrypts with the current key only', () => {
    const stored = cipher.encrypt(SECRET, APPLICATION);

    expect(new SecretCipher(CURRENT).decrypt(stored, APPLICATION)).toBe(SECRET);
    expect(() =>
      new SecretCipher(PREVIOUS).decrypt(stored, APPLICATION),
    ).toThrow(SecretDecryptionError);
  });

  it('decrypts what either key encrypted', () => {
    expect(cipher.decrypt(fromBefore, APPLICATION)).toBe(SECRET);
    expect(
      cipher.decrypt(cipher.encrypt(SECRET, APPLICATION), APPLICATION),
    ).toBe(SECRET);
  });

  it.each([undefined, ''])('has no previous key when it is %j', (previous) => {
    expect(() =>
      new SecretCipher(CURRENT, previous).decrypt(fromBefore, APPLICATION),
    ).toThrow(SecretDecryptionError);
  });

  it('knows which values the current key already encrypted', () => {
    const current = cipher.encrypt(SECRET, APPLICATION);

    expect(cipher.usesCurrentKey(current, APPLICATION)).toBe(true);
    expect(cipher.usesCurrentKey(fromBefore, APPLICATION)).toBe(false);
    expect(cipher.usesCurrentKey(SECRET, APPLICATION)).toBe(false); // plain
    expect(cipher.usesCurrentKey('enc:v1:garbage', APPLICATION)).toBe(false);
  });

  it('refuses to be built with something that is not a key', () => {
    expect(() => new SecretCipher('too-short')).toThrow('32 random bytes');
    expect(() => new SecretCipher(CURRENT, 'too-short')).toThrow(
      '32 random bytes',
    );
  });
});
