import { createCipheriv, randomBytes } from 'node:crypto';
import {
  decrypt,
  encrypt,
  isEncrypted,
  parseEncryptionKey,
  SecretDecryptionError,
} from './secret-box.js';

const KEY = randomBytes(32);
const OTHER_KEY = randomBytes(32);
const APPLICATION = 'cm4application0000000000001';
const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const BOT_TOKEN = '123456789:AAHfakeTokenForTestsOnly_abcdefghij';

/** The bytes of a stored value, so a test can damage one part of it. */
function parts(stored: string) {
  const bytes = Buffer.from(stored.slice('enc:v1:'.length), 'base64');
  return {
    iv: bytes.subarray(0, 12),
    tag: bytes.subarray(12, 28),
    ciphertext: bytes.subarray(28),
  };
}
const stored = (...buffers: Buffer[]) =>
  `enc:v1:${Buffer.concat(buffers).toString('base64')}`;
const flipOneBit = (buffer: Buffer) => {
  const copy = Buffer.from(buffer);
  copy[0] ^= 1;
  return copy;
};

/** Every failure must be a SecretDecryptionError, with a message that leaks nothing. */
function failureOf(value: string, keys = [KEY], application = APPLICATION) {
  let thrown: unknown;
  try {
    decrypt(value, keys, application);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(SecretDecryptionError);
  const { message } = thrown as SecretDecryptionError;
  for (const leak of [
    SECRET,
    value,
    value.slice('enc:v1:'.length),
    ...keys.flatMap((key) => [key.toString('base64'), key.toString('hex')]),
  ]) {
    if (leak.length > 8) expect(message).not.toContain(leak);
  }
  return message;
}

describe('secret box (AES-256-GCM)', () => {
  it.each([SECRET, BOT_TOKEN, 'ünicode ✓', ''])(
    'gives back what was encrypted: %j',
    (value) => {
      expect(
        decrypt(encrypt(value, KEY, APPLICATION), [KEY], APPLICATION),
      ).toBe(value);
    },
  );

  it('stores enc:v1: then base64(iv | tag | ciphertext), with nothing readable in it', () => {
    const value = encrypt(SECRET, KEY, APPLICATION);

    expect(value).toMatch(/^enc:v1:[A-Za-z0-9+/]+={0,2}$/);
    expect(value).not.toContain(SECRET);
    expect(value).not.toContain(Buffer.from(SECRET).toString('base64'));
    const { iv, tag, ciphertext } = parts(value);
    expect([iv.length, tag.length]).toEqual([12, 16]);
    expect(ciphertext.length).toBe(SECRET.length); // GCM adds no padding
  });

  it('uses a new random IV every time, so equal values look different', () => {
    const first = encrypt(SECRET, KEY, APPLICATION);
    const second = encrypt(SECRET, KEY, APPLICATION);

    expect(second).not.toBe(first);
    expect(parts(second).iv).not.toEqual(parts(first).iv);
    expect(decrypt(second, [KEY], APPLICATION)).toBe(SECRET);
  });

  describe('refusing what was changed', () => {
    const value = encrypt(SECRET, KEY, APPLICATION);
    const { iv, tag, ciphertext } = parts(value);

    it.each([
      ['a bit of the IV is flipped', stored(flipOneBit(iv), tag, ciphertext)],
      ['a bit of the tag is flipped', stored(iv, flipOneBit(tag), ciphertext)],
      [
        'a bit of the ciphertext is flipped',
        stored(iv, tag, flipOneBit(ciphertext)),
      ],
      ['the end is cut off', stored(iv, tag, ciphertext.subarray(1))],
      ['bytes are added', stored(iv, tag, ciphertext, Buffer.from('x'))],
    ])('fails when %s', (_what, damaged) => {
      failureOf(damaged);
    });

    it("fails for another application's value", () => {
      failureOf(value, [KEY], 'cm4application0000000000002');
    });

    it('fails with the wrong key', () => {
      failureOf(value, [OTHER_KEY]);
    });

    it('does not accept a shortened tag, which would be easier to forge', () => {
      // A real encryption with a 4-byte tag: valid for Node unless the tag
      // length is fixed.
      const cipher = createCipheriv('aes-256-gcm', KEY, iv, {
        authTagLength: 4,
      });
      cipher.setAAD(Buffer.from(APPLICATION));
      const short = Buffer.concat([cipher.update('x'), cipher.final()]);

      failureOf(stored(iv, cipher.getAuthTag(), short));
      failureOf(stored(iv, tag.subarray(0, 4)));
    });
  });

  it('decrypts with the previous key when the current one does not fit', () => {
    const old = encrypt(SECRET, OTHER_KEY, APPLICATION);

    expect(decrypt(old, [KEY, OTHER_KEY], APPLICATION)).toBe(SECRET);
    failureOf(old, [KEY]);
  });

  it.each([SECRET, BOT_TOKEN, ''])(
    'returns a plain value written before encryption as it is: %j',
    (plain) => {
      expect(decrypt(plain, [KEY], APPLICATION)).toBe(plain);
      expect(isEncrypted(plain)).toBe(false);
    },
  );

  it.each([
    ['nothing after the prefix', 'enc:v1:'],
    ['a version this code does not know', 'enc:v2:AAAA'],
    ['no version', 'enc:AAAA'],
    ['characters that are not base64', 'enc:v1:not base64 at all!'],
    ['base64url characters', `enc:v1:${'-_'.repeat(30)}`],
    ['too few bytes', `enc:v1:${Buffer.alloc(27).toString('base64')}`],
  ])('fails clearly for a malformed value: %s', (_what, value) => {
    expect(isEncrypted(value)).toBe(true);
    expect(failureOf(value)).not.toBe('');
  });

  it('marks what it writes as encrypted', () => {
    expect(isEncrypted(encrypt(SECRET, KEY, APPLICATION))).toBe(true);
  });
});

describe('parseEncryptionKey', () => {
  it('reads 32 bytes written as base64', () => {
    expect(parseEncryptionKey(KEY.toString('base64'))).toEqual(KEY);
  });

  it.each([
    ['31 bytes', randomBytes(31).toString('base64')],
    ['33 bytes', randomBytes(33).toString('base64')],
    ['nothing', ''],
    ['spaces around it', ` ${KEY.toString('base64')} `],
    ['a newline after it', `${KEY.toString('base64')}\n`],
    ['no padding', KEY.toString('base64').replace(/=+$/, '')],
    ['base64url', `${'-_'.repeat(21)}A=`],
    ['a placeholder', 'change-me-run-the-command-above'],
  ])('refuses %s', (_what, text) => {
    expect(parseEncryptionKey(text)).toBeNull();
  });
});
