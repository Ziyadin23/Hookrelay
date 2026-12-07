import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module.js';
import { DeliveryWorkerModule } from './delivery/delivery-worker.module.js';
import { PrismaModule } from './prisma/prisma.module.js';

/** Root module of the worker process: no HTTP server, just queue consumers. */
@Module({
  imports: [ConfigModule, PrismaModule, DeliveryWorkerModule],
})
export class WorkerModule {}
