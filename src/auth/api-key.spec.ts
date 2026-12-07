import {
  bearerToken,
  generateApiKey,
  hashApiKey,
  looksLikeApiKey,
  secretsEqual,
} from './api-key.js';

describe('generateApiKey', () => {
  it('produces an hr_-prefixed key with 32 random bytes', () => {
    const { key } = generateApiKey();
    expect(key).toMatch(/^hr_[A-Za-z0-9_-]{43}$/); // 32 bytes = 43 base64url chars
  });

  it('returns a hash that matches hashApiKey(key) and is not the key', () => {
    const { key, hash } = generateApiKey();
    expect(hash).toBe(hashApiKey(key));
    expect(hash).not.toContain(key);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('returns a short display prefix taken from the key', () => {
    const { key, prefix } = generateApiKey();
    expect(prefix).toHaveLength(11);
    expect(key.startsWith(prefix)).toBe(true);
  });

  it('never repeats', () => {
    const keys = new Set(
      Array.from({ length: 1000 }, () => generateApiKey().key),
    );
    expect(keys.size).toBe(1000);
  });
});

describe('looksLikeApiKey', () => {
  it('recognises the hr_ prefix', () => {
    expect(looksLikeApiKey('hr_abc')).toBe(true);
    expect(looksLikeApiKey('sk_abc')).toBe(false);
  });
});

describe('secretsEqual', () => {
  it('compares values, including ones of different lengths', () => {
    expect(secretsEqual('same-secret', 'same-secret')).toBe(true);
    expect(secretsEqual('same-secret', 'other-secret')).toBe(false);
    expect(secretsEqual('a', 'a-much-longer-value')).toBe(false);
  });
});

describe('bearerToken', () => {
  it.each([
    ['Bearer abc', 'abc'],
    ['bearer abc', 'abc'],
    [undefined, null],
    ['', null],
    ['Basic abc', null],
    ['Bearer', null],
  ])('%p -> %p', (header, expected) => {
    expect(bearerToken(header)).toBe(expected);
  });
});
