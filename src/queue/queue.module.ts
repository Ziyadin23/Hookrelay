import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfigService } from '../config/app-config.js';
import { DeliveryQueue } from './delivery-queue.js';
import {
  DELIVERY_QUEUE,
  MAINTENANCE_QUEUE,
  RETENTION_QUEUE,
} from './queue.constants.js';

/**
 * Redis is only a scheduler here: Postgres holds every delivery's state and
 * attempt history. So finished jobs are removed straight away (Redis holds only
 * future work), which also lets the reconciler re-add a job with the same ID
 * if one ever goes missing.
 */
const defaultJobOptions = {
  removeOnComplete: true,
  removeOnFail: true,
  // A *receiver* failing is not a job failure: it's recorded and the job
  // completes. A job only fails when *we* fail (e.g. Postgres is unreachable);
  // then BullMQ retries it a few times before the reconciler takes over.
  attempts: 5,
  backoff: { type: 'exponential', delay: 1000 },
};

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: AppConfigService) => ({
        connection: { url: config.get('REDIS_URL', { infer: true }) },
        prefix: 'hookrelay',
      }),
    }),
    BullModule.registerQueue(
      { name: DELIVERY_QUEUE, defaultJobOptions },
      { name: MAINTENANCE_QUEUE, defaultJobOptions },
      { name: RETENTION_QUEUE, defaultJobOptions },
    ),
  ],
  providers: [DeliveryQueue],
  exports: [BullModule, DeliveryQueue],
})
export class QueueModule {}
