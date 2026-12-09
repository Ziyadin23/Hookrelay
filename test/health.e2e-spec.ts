import { Redis } from 'ioredis';
import { REDIS } from '../src/redis/redis.module.js';
import { createTestApp, TestContext } from './helpers/test-app.js';

describe('Health', () => {
  describe('with all dependencies up', () => {
    let ctx: TestContext;
    beforeAll(async () => {
      ctx = await createTestApp();
    });
    afterAll(() => ctx.app.close());

    it('GET /health reports the process is alive', async () => {
      await ctx.http().get('/health').expect(200, { status: 'ok' });
    });

    it('GET /health/ready reports database and redis up', async () => {
      await ctx
        .http()
        .get('/health/ready')
        .expect(200, {
          status: 'ok',
          checks: { database: 'up', redis: 'up' },
        });
    });
  });

  describe('with Redis unreachable', () => {
    let ctx: TestContext;
    beforeAll(async () => {
      // A test double instead of a real client pointed at a closed port: a real
      // client's failed connection leaves ioredis timers running after the test.
      const unreachableRedis = {
        status: 'end',
        ping: () => Promise.reject(new Error('Connection is closed.')),
        quit: () => Promise.reject(new Error('Connection is closed.')),
        disconnect: () => undefined,
      } as unknown as Redis;
      ctx = await createTestApp((b) =>
        b.overrideProvider(REDIS).useValue(unreachableRedis),
      );
    });
    afterAll(() => ctx.app.close());

    it('liveness still passes: the process itself is fine', async () => {
      await ctx.http().get('/health').expect(200);
    });

    it('readiness stays 200 but reports degraded: the API accepts events without Redis', async () => {
      const res = await ctx.http().get('/health/ready').expect(200);
      expect(res.body).toEqual({
        status: 'degraded',
        checks: { database: 'up', redis: 'down' },
      });
    });
  });
});
