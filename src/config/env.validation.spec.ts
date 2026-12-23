import dotenv from 'dotenv';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NodeEnv, validateEnv } from './env.validation.js';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  ADMIN_API_KEY: 'x'.repeat(32),
  SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
};

describe('validateEnv', () => {
  it('accepts a valid environment and applies defaults', () => {
    const env = validateEnv(valid);
    expect(env.PORT).toBe(3000);
    expect(env.NODE_ENV).toBe(NodeEnv.Development);
  });

  it('converts PORT from a string, as it arrives from the environment', () => {
    expect(validateEnv({ ...valid, PORT: '8080' }).PORT).toBe(8080);
  });

  it.each([
    ['missing DATABASE_URL', { DATABASE_URL: undefined }, 'DATABASE_URL'],
    [
      'non-postgres DATABASE_URL',
      { DATABASE_URL: 'mysql://x' },
      'DATABASE_URL',
    ],
    ['non-redis REDIS_URL', { REDIS_URL: 'http://x' }, 'REDIS_URL'],
    ['short ADMIN_API_KEY', { ADMIN_API_KEY: 'short' }, 'ADMIN_API_KEY'],
    ['non-numeric PORT', { PORT: 'abc' }, 'PORT'],
    ['out-of-range PORT', { PORT: '70000' }, 'PORT'],
    ['unknown NODE_ENV', { NODE_ENV: 'staging' }, 'NODE_ENV'],
    ['bad RETRY_SCHEDULE', { RETRY_SCHEDULE: '5s,soon' }, 'RETRY_SCHEDULE'],
    [
      'zero ENDPOINT_DISABLE_THRESHOLD',
      { ENDPOINT_DISABLE_THRESHOLD: '0' },
      'ENDPOINT_DISABLE_THRESHOLD',
    ],
    [
      'negative INGEST_RATE_LIMIT_PER_SECOND',
      { INGEST_RATE_LIMIT_PER_SECOND: '-1' },
      'INGEST_RATE_LIMIT_PER_SECOND',
    ],
    [
      'fractional INGEST_RATE_LIMIT_PER_SECOND',
      { INGEST_RATE_LIMIT_PER_SECOND: '1.5' },
      'INGEST_RATE_LIMIT_PER_SECOND',
    ],
    [
      'non-numeric INGEST_RATE_LIMIT_PER_SECOND',
      { INGEST_RATE_LIMIT_PER_SECOND: 'fast' },
      'INGEST_RATE_LIMIT_PER_SECOND',
    ],
    // 0 turns the limit off, so a blank value must not be read as 0.
    [
      'blank INGEST_RATE_LIMIT_PER_SECOND',
      { INGEST_RATE_LIMIT_PER_SECOND: '' },
      'INGEST_RATE_LIMIT_PER_SECOND',
    ],
    // 0 would refuse every endpoint; a blank value is read as 0.
    [
      'zero MAX_ENDPOINTS_PER_APPLICATION',
      { MAX_ENDPOINTS_PER_APPLICATION: '0' },
      'MAX_ENDPOINTS_PER_APPLICATION',
    ],
    [
      'blank MAX_ENDPOINTS_PER_APPLICATION',
      { MAX_ENDPOINTS_PER_APPLICATION: '' },
      'MAX_ENDPOINTS_PER_APPLICATION',
    ],
    [
      'fractional MAX_ENDPOINTS_PER_APPLICATION',
      { MAX_ENDPOINTS_PER_APPLICATION: '1.5' },
      'MAX_ENDPOINTS_PER_APPLICATION',
    ],
    // 0 means "automatic", so a blank value (which reads as 0) is allowed; the
    // rest must be a whole number of connections, not absurdly many.
    [
      'negative DATABASE_POOL_SIZE',
      { DATABASE_POOL_SIZE: '-1' },
      'DATABASE_POOL_SIZE',
    ],
    [
      'fractional DATABASE_POOL_SIZE',
      { DATABASE_POOL_SIZE: '2.5' },
      'DATABASE_POOL_SIZE',
    ],
    [
      'non-numeric DATABASE_POOL_SIZE',
      { DATABASE_POOL_SIZE: 'many' },
      'DATABASE_POOL_SIZE',
    ],
    [
      'huge DATABASE_POOL_SIZE',
      { DATABASE_POOL_SIZE: '100000' },
      'DATABASE_POOL_SIZE',
    ],
    // Every endpoint needs at least one slot, or it could never be delivered to.
    [
      'zero ENDPOINT_MAX_CONCURRENCY',
      { ENDPOINT_MAX_CONCURRENCY: '0' },
      'ENDPOINT_MAX_CONCURRENCY',
    ],
    [
      'negative ENDPOINT_MAX_CONCURRENCY',
      { ENDPOINT_MAX_CONCURRENCY: '-3' },
      'ENDPOINT_MAX_CONCURRENCY',
    ],
    [
      'fractional ENDPOINT_MAX_CONCURRENCY',
      { ENDPOINT_MAX_CONCURRENCY: '2.5' },
      'ENDPOINT_MAX_CONCURRENCY',
    ],
    [
      'non-numeric ENDPOINT_MAX_CONCURRENCY',
      { ENDPOINT_MAX_CONCURRENCY: 'many' },
      'ENDPOINT_MAX_CONCURRENCY',
    ],
    [
      'blank ENDPOINT_MAX_CONCURRENCY',
      { ENDPOINT_MAX_CONCURRENCY: '' },
      'ENDPOINT_MAX_CONCURRENCY',
    ],
    [
      'whitespace-only ENDPOINT_MAX_CONCURRENCY',
      { ENDPOINT_MAX_CONCURRENCY: '  ' },
      'ENDPOINT_MAX_CONCURRENCY',
    ],
  ])('rejects %s', (_label, override, field) => {
    expect(() => validateEnv({ ...valid, ...override })).toThrow(field);
  });

  it('parses ALLOW_PRIVATE_URLS strictly: only "true" enables it', () => {
    expect(validateEnv(valid).ALLOW_PRIVATE_URLS).toBe(false);
    expect(
      validateEnv({ ...valid, ALLOW_PRIVATE_URLS: 'true' }).ALLOW_PRIVATE_URLS,
    ).toBe(true);
    expect(
      validateEnv({ ...valid, ALLOW_PRIVATE_URLS: 'yes' }).ALLOW_PRIVATE_URLS,
    ).toBe(false);
  });

  it('defaults the retry schedule and disable threshold', () => {
    const env = validateEnv(valid);
    expect(env.RETRY_SCHEDULE).toBe('5s,5m,30m,2h,5h,10h');
    expect(env.ENDPOINT_DISABLE_THRESHOLD).toBe(5);
  });

  it('defaults EVENT_RETENTION_DAYS to 30 and rejects values below 1', () => {
    expect(validateEnv(valid).EVENT_RETENTION_DAYS).toBe(30);
    expect(
      validateEnv({ ...valid, EVENT_RETENTION_DAYS: '7' }).EVENT_RETENTION_DAYS,
    ).toBe(7);
    expect(() => validateEnv({ ...valid, EVENT_RETENTION_DAYS: '0' })).toThrow(
      'EVENT_RETENTION_DAYS',
    );
  });

  it('defaults INGEST_RATE_LIMIT_PER_SECOND to 100 and accepts 0, which turns the limit off', () => {
    expect(validateEnv(valid).INGEST_RATE_LIMIT_PER_SECOND).toBe(100);
    expect(
      validateEnv({ ...valid, INGEST_RATE_LIMIT_PER_SECOND: '25' })
        .INGEST_RATE_LIMIT_PER_SECOND,
    ).toBe(25);
    expect(
      validateEnv({ ...valid, INGEST_RATE_LIMIT_PER_SECOND: '0' })
        .INGEST_RATE_LIMIT_PER_SECOND,
    ).toBe(0);
  });

  it('defaults ENDPOINT_MAX_CONCURRENCY to 5 and reads it from a string', () => {
    expect(validateEnv(valid).ENDPOINT_MAX_CONCURRENCY).toBe(5);
    expect(
      validateEnv({ ...valid, ENDPOINT_MAX_CONCURRENCY: '1' })
        .ENDPOINT_MAX_CONCURRENCY,
    ).toBe(1);
    expect(
      validateEnv({ ...valid, ENDPOINT_MAX_CONCURRENCY: '20' })
        .ENDPOINT_MAX_CONCURRENCY,
    ).toBe(20);
  });

  it('lists every problem at once', () => {
    expect(() => validateEnv({})).toThrow(
      /DATABASE_URL[\s\S]*REDIS_URL[\s\S]*ADMIN_API_KEY/,
    );
  });
});

/**
 * `cp .env.example .env` and forgetting to edit it must not start a service
 * whose admin key everybody can read in the repository.
 */
describe('validateEnv: the ADMIN_API_KEY placeholder', () => {
  const generateKeyCommand = `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`;

  it.each([
    [
      'as shipped in .env.example',
      'change-me-to-a-long-random-string-at-least-32-chars',
    ],
    ['in capitals', 'CHANGE-ME-TO-A-LONG-RANDOM-STRING-AT-LEAST-32-CHARS'],
    ['in mixed case', `Change-Me-${'x'.repeat(32)}`],
  ])('rejects the placeholder %s', (_label, key) => {
    expect(() => validateEnv({ ...valid, ADMIN_API_KEY: key })).toThrow(
      /ADMIN_API_KEY[^\n]*change-me/,
    );
  });

  it('tells you how to generate a real key', () => {
    expect(() =>
      validateEnv({ ...valid, ADMIN_API_KEY: `change-me-${'x'.repeat(32)}` }),
    ).toThrow(generateKeyCommand);
  });

  it('does not call a missing key a placeholder', () => {
    expect(() => validateEnv({ ...valid, ADMIN_API_KEY: undefined })).toThrow(
      'ADMIN_API_KEY must be at least 32 characters',
    );
    expect(() =>
      validateEnv({ ...valid, ADMIN_API_KEY: undefined }),
    ).not.toThrow(/placeholder/);
  });

  it('only refuses a key that starts with the placeholder', () => {
    const key = `my-change-me-${'x'.repeat(32)}`;
    expect(validateEnv({ ...valid, ADMIN_API_KEY: key }).ADMIN_API_KEY).toBe(
      key,
    );
  });

  it('accepts a key generated with the command it recommends', () => {
    const key = randomBytes(32).toString('base64url'); // what the command prints
    expect(validateEnv({ ...valid, ADMIN_API_KEY: key }).ADMIN_API_KEY).toBe(
      key,
    );
  });

  describe('.env.example, as read by the same parser the app uses', () => {
    const example = dotenv.parse(
      readFileSync(
        fileURLToPath(new URL('../../.env.example', import.meta.url)),
      ),
    );

    it('is refused as shipped, for its two keys and nothing else', () => {
      let message = '';
      try {
        validateEnv(example);
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toMatch(/- ADMIN_API_KEY:/);
      expect(message).toMatch(/- SECRETS_ENCRYPTION_KEY:/);
      expect(message.match(/^ {2}- /gm)).toHaveLength(2);
    });

    it('is accepted once both keys are replaced', () => {
      const env = validateEnv({
        ...example,
        ADMIN_API_KEY: randomBytes(32).toString('base64url'),
        SECRETS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      });

      expect(env.NODE_ENV).toBe(NodeEnv.Development);
    });
  });
});

/**
 * The key that encrypts endpoint secrets and bot tokens (ADR 0011). A wrong one
 * must stop the start: there is no fallback to storing them as they are.
 */
describe('validateEnv: SECRETS_ENCRYPTION_KEY', () => {
  const generateKeyCommand = `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`;
  const errorFor = (override: Record<string, unknown>) => {
    try {
      validateEnv({ ...valid, ...override });
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  };

  it('accepts 32 random bytes written as base64', () => {
    const key = randomBytes(32).toString('base64'); // what the command prints
    expect(
      validateEnv({ ...valid, SECRETS_ENCRYPTION_KEY: key })
        .SECRETS_ENCRYPTION_KEY,
    ).toBe(key);
  });

  it.each([
    ['missing', undefined],
    ['blank', ''],
    ['31 bytes long', randomBytes(31).toString('base64')],
    ['33 bytes long', randomBytes(33).toString('base64')],
    ['written as base64url', Buffer.alloc(32, 0xfb).toString('base64url')],
    ['not base64', 'this is not a key, but it is long enough to look like one'],
    ['the .env.example placeholder', 'change-me-to-32-random-bytes-in-base64'],
  ])('rejects a key that is %s, and says how to make one', (_label, key) => {
    const message = errorFor({ SECRETS_ENCRYPTION_KEY: key });

    expect(message).toMatch(/- SECRETS_ENCRYPTION_KEY:[^\n]*32 random bytes/);
    expect(message).toContain(generateKeyCommand);
  });

  it('never prints the key it refuses', () => {
    const almost = randomBytes(31).toString('base64');

    const message = errorFor({
      SECRETS_ENCRYPTION_KEY: almost,
      SECRETS_ENCRYPTION_KEY_PREVIOUS: almost,
    });

    expect(message).toContain('SECRETS_ENCRYPTION_KEY_PREVIOUS');
    expect(message).not.toContain(almost);
  });

  describe('SECRETS_ENCRYPTION_KEY_PREVIOUS', () => {
    it.each([
      ['unset', undefined],
      ['blank', ''],
      ['only spaces', '   '],
    ])('means there is no previous key when it is %s', (_label, key) => {
      expect(
        validateEnv({ ...valid, SECRETS_ENCRYPTION_KEY_PREVIOUS: key })
          .SECRETS_ENCRYPTION_KEY_PREVIOUS,
      ).toBeUndefined();
    });

    it('takes a valid key', () => {
      const key = randomBytes(32).toString('base64');
      expect(
        validateEnv({ ...valid, SECRETS_ENCRYPTION_KEY_PREVIOUS: key })
          .SECRETS_ENCRYPTION_KEY_PREVIOUS,
      ).toBe(key);
    });

    it('is checked like the current key when set', () => {
      expect(errorFor({ SECRETS_ENCRYPTION_KEY_PREVIOUS: 'old-key' })).toMatch(
        /- SECRETS_ENCRYPTION_KEY_PREVIOUS:[^\n]*32 random bytes/,
      );
    });
  });
});
