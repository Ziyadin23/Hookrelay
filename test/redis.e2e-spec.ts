import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { REDIS, RedisModule } from '../src/redis/redis.module.js';
import { CuttableProxy } from './helpers/cuttable-proxy.js';
import { TEST_ENV } from './test-env.js';
import { waitFor } from './helpers/wait-for.js';

/**
 * How a process's own Redis client behaves while Redis is unreachable. Only
 * RedisModule is booted, with its URL pointing at a proxy that can be cut.
 */
describe('Redis client roles', () => {
  let proxy: CuttableProxy;
  let moduleRef: TestingModule;
  let redis: Redis;

  const boot = async (role: 'producer' | 'consumer') => {
    proxy = await CuttableProxy.start(TEST_ENV.REDIS_URL);
    // RedisModule only reads REDIS_URL, so a config stand-in is enough.
    @Global()
    @Module({
      providers: [
        { provide: ConfigService, useValue: { get: () => proxy.url } },
      ],
      exports: [ConfigService],
    })
    class ConfigStandIn {}
    moduleRef = await Test.createTestingModule({
      imports: [ConfigStandIn, RedisModule.forRoot(role)],
    }).compile();
    await moduleRef.init();
    redis = moduleRef.get<Redis>(REDIS);
    await waitFor(async () => redis.status === 'ready');
  };

  afterEach(async () => {
    await moduleRef.close();
    await proxy.cut(); // the test restored it
  });

  /** Redis comes back: the client reconnects by itself and works again. */
  const recover = async () => {
    await proxy.restore();
    await waitFor(async () => redis.status === 'ready');
    expect(await redis.ping()).toBe('PONG');
  };

  /** Commands waiting for a connection. Private in ioredis's types. */
  const offlineQueueLength = () =>
    (redis as unknown as { offlineQueue: { length: number } }).offlineQueue
      .length;

  it("the API's client (producer) rejects a command at once while Redis is down", async () => {
    await boot('producer');
    await proxy.cut();
    await waitFor(async () => redis.status !== 'ready');

    const reply = redis.ping();
    // Checked before awaiting anything: a command parked in the offline queue
    // would sit in memory until ioredis gives up reconnecting, and then be sent
    // as a burst.
    expect(offlineQueueLength()).toBe(0);
    await expect(reply).rejects.toThrow();

    await recover();
  });

  it("the worker's client (consumer) keeps waiting for the reconnect, as before", async () => {
    await boot('consumer');
    await proxy.cut();
    await waitFor(async () => redis.status !== 'ready');

    const reply = redis.ping();
    expect(offlineQueueLength()).toBe(1);
    // ioredis gives up on parked commands after a couple of reconnect attempts.
    await expect(reply).rejects.toThrow();

    await recover();
  });
});
