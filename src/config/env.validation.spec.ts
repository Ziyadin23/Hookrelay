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
  ])('rejects %s', (_label, override, field) => {
    expect(() => validateEnv({ ...valid, ...override })).toThrow(field);
  });

  it('lists every problem at once', () => {
    expect(() => validateEnv({})).toThrow(
      /DATABASE_URL[\s\S]*REDIS_URL[\s\S]*ADMIN_API_KEY/,
    );
  });
});
