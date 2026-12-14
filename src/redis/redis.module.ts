import {
  DynamicModule,
  Global,
  Inject,
  Module,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import type { AppConfigService } from '../config/app-config.js';

/** Injection token for the shared ioredis client. */
export const REDIS = Symbol('REDIS');

@Global()
@Module({})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /**
   * `role` decides what a command does while Redis is unreachable, the same
   * split as `QueueModule.forRoot()`:
   *
   * - `producer` (the API) uses Redis inside HTTP handlers (the ingestion rate
   *   limit, the readiness check) and never needs the answer: it carries on
   *   without it. With ioredis's default offline queue, a command sent while
   *   Redis is down waits in memory for a couple of reconnect attempts (about
   *   20s against a host that doesn't answer) and, if Redis returns first, is
   *   sent late, long after its request was answered. `enableOfflineQueue:
   *   false` rejects it at once instead.
   * - `consumer` (the worker) keeps the default: its token bucket needs an answer
   *   before it can send, so it waits out a reconnect.
   */
  static forRoot(role: 'producer' | 'consumer'): DynamicModule {
    return {
      module: RedisModule,
      providers: [
        {
          provide: REDIS,
          inject: [ConfigService],
          useFactory: (config: AppConfigService) =>
            new Redis(config.get('REDIS_URL', { infer: true }), {
              // Fail fast instead of queueing commands forever while Redis is down.
              maxRetriesPerRequest: 1,
              enableOfflineQueue: role === 'consumer',
            }),
        },
      ],
      exports: [REDIS],
    };
  }

  async onApplicationShutdown(): Promise<void> {
    // quit() lets pending commands finish, then closes. It rejects if the
    // connection can't be used at all (e.g. Redis is down); then just drop it.
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }
}
