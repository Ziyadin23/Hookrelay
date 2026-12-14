import { NodeEnv, validateEnv } from './env.validation.js';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  ADMIN_API_KEY: 'x'.repeat(32),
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

  it('lists every problem at once', () => {
    expect(() => validateEnv({})).toThrow(
      /DATABASE_URL[\s\S]*REDIS_URL[\s\S]*ADMIN_API_KEY/,
    );
  });
});
