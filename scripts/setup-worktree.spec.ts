import { claimOf, databaseName, pickRedisDb } from './setup-worktree.js';

describe('databaseName', () => {
  it('turns the directory name into a Postgres name', () => {
    expect(databaseName('Fix-76.autoRefresh v2')).toBe(
      'hookrelay_test_fix_76_autorefresh_v2',
    );
  });

  it('cuts it to the 63 bytes Postgres keeps, also for non-ASCII names', () => {
    expect(databaseName('x'.repeat(100))).toHaveLength(63);
    expect(Buffer.byteLength(databaseName('ветка'.repeat(20)))).toBe(63);
  });

  it('adds a number when another worktree has the name already', () => {
    const taken = new Set(['hookrelay_test_a_b', 'hookrelay_test_a_b_2']);

    expect(databaseName('a-b', taken)).toBe('hookrelay_test_a_b_3');
  });

  it('stays within 63 bytes with the number added', () => {
    const long = 'x'.repeat(100);

    const second = databaseName(long, new Set([databaseName(long)]));

    expect(second).toHaveLength(63);
    expect(second.endsWith('x_2')).toBe(true);
  });
});

describe('pickRedisDb', () => {
  it('starts at 2: db 0 is dev and db 1 the main checkout', () => {
    expect(pickRedisDb(new Set())).toBe(2);
  });

  it('takes the first db that is free', () => {
    expect(pickRedisDb(new Set([2, 3, 5]))).toBe(4);
  });

  it('finds none when 2 to 15 are all taken', () => {
    const all = Array.from({ length: 14 }, (_, i) => i + 2);

    expect(pickRedisDb(new Set(all))).toBeUndefined();
  });
});

describe('claimOf', () => {
  it('reads the database and Redis db from a .env.test', () => {
    const file = `# comment
TEST_DATABASE_URL=postgresql://u:p@localhost:5432/hookrelay_test_x
TEST_REDIS_URL=redis://localhost:6379/7
`;

    expect(claimOf(file)).toEqual({
      database: 'hookrelay_test_x',
      redisDb: 7,
    });
  });

  it('claims nothing for what the file does not set', () => {
    expect(claimOf('TEST_DATABASE_URL=not a url')).toEqual({
      database: '',
      redisDb: 0,
    });
  });
});
