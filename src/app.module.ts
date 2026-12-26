import { Module } from '@nestjs/common';
import { ApplicationsModule } from './applications/applications.module.js';
import { AuthModule } from './auth/auth.module.js';
import { ConfigModule } from './config/config.module.js';
import { CryptoModule } from './crypto/crypto.module.js';
import { EndpointsModule } from './endpoints/endpoints.module.js';
import { EventsModule } from './events/events.module.js';
import { HealthModule } from './health/health.module.js';
import { LoggingModule } from './logging/logging.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { RedisModule } from './redis/redis.module.js';
import { SecurityModule } from './security/security.module.js';
import { StatsModule } from './stats/stats.module.js';

/** Root module of the API process. */
@Module({
  imports: [
    ConfigModule,
    CryptoModule,
    LoggingModule.forRoot('api'),
    PrismaModule.forRoot('api'),
    RedisModule.forRoot('producer'),
    SecurityModule,
    AuthModule,
    HealthModule,
    ApplicationsModule,
    EndpointsModule,
    EventsModule,
    StatsModule,
  ],
})
export class AppModule {}
