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
      // Never connects (lazyConnect) and refuses to queue commands, so every
      // command fails immediately: exactly what the app sees when Redis is down.
      const deadRedis = new Redis('redis://127.0.0.1:1', {
        lazyConnect: true,
        enableOfflineQueue: false,
      });
      deadRedis.on('error', () => {});
      ctx = await createTestApp((b) =>
        b.overrideProvider(REDIS).useValue(deadRedis),
      );
    });
    afterAll(() => ctx.app.close());

    it('liveness still passes: the process itself is fine', async () => {
      await ctx.http().get('/health').expect(200);
    });

    it('readiness returns 503 and names the failing dependency', async () => {
      const res = await ctx.http().get('/health/ready').expect(503);
      expect(res.body.checks).toEqual({ database: 'up', redis: 'down' });
    });
  });
});
