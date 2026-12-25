import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module.js';
import { CryptoModule } from './crypto/crypto.module.js';
import { DeliveryWorkerModule } from './delivery/delivery-worker.module.js';
import { LoggingModule } from './logging/logging.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { RedisModule } from './redis/redis.module.js';
import { SecurityModule } from './security/security.module.js';

/** Root module of the worker process: no HTTP server, just queue consumers. */
@Module({
  imports: [
    ConfigModule,
    CryptoModule,
    LoggingModule.forRoot('worker'),
    PrismaModule.forRoot('worker'),
    RedisModule.forRoot('consumer'),
    SecurityModule,
    DeliveryWorkerModule,
  ],
})
export class WorkerModule {}
