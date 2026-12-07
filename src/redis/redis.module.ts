import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import type { AppConfigService } from '../config/app-config.js';

/** Injection token for the shared ioredis client. */
export const REDIS = Symbol('REDIS');

@Global()
@Module({
  providers: [
    {
      provide: REDIS,
      inject: [ConfigService],
      useFactory: (config: AppConfigService) =>
        new Redis(config.get('REDIS_URL', { infer: true }), {
          // Fail fast instead of queueing commands forever while Redis is down.
          maxRetriesPerRequest: 1,
        }),
    },
  ],
  exports: [REDIS],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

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
