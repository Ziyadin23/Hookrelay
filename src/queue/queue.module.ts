import { BullModule } from '@nestjs/bullmq';
import { DynamicModule, Module } from '@nestjs/common';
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
  // then BullMQ retries it a few times before the reconciler takes over. That is
  // safe while nothing has been sent: a run starts by reading Postgres and
  // taking the endpoint's limits, and a retry just repeats that. After the send
  // it is not (each run sends again), so a failure to record the attempt does
  // not fail the job: the processor puts it back in the queue to wait instead
  // (RecordFailedError).
  attempts: 5,
  backoff: { type: 'exponential', delay: 1000 },
};

@Module({
  imports: [
    BullModule.registerQueue(
      { name: DELIVERY_QUEUE, defaultJobOptions },
      { name: MAINTENANCE_QUEUE, defaultJobOptions },
      { name: RETENTION_QUEUE, defaultJobOptions },
    ),
  ],
  providers: [DeliveryQueue],
  exports: [BullModule, DeliveryQueue],
})
export class QueueModule {
  /**
   * The Redis connection is chosen per process, and `role` is why this is a
   * `forRoot()` and not a static option:
   *
   * - `producer` (the API) enqueues inside HTTP handlers. With ioredis's
   *   default offline queue a command sent while Redis is down is parked in
   *   memory for minutes (until the client gives up reconnecting) and is then
   *   sent as a burst. `enableOfflineQueue: false` makes it fail at once
   *   instead. That is fine: the delivery is already PENDING in Postgres and
   *   the reconciler enqueues it later.
   * - `consumer` (the worker) keeps the default. Its BullMQ Workers are built
   *   from the registered queue's connection options, so one setting for
   *   both would also change them: a consumer must wait out a reconnect, not
   *   fail its blocking commands.
   */
  static forRoot(role: 'producer' | 'consumer'): DynamicModule {
    return {
      module: QueueModule,
      imports: [
        BullModule.forRootAsync({
          inject: [ConfigService],
          useFactory: (config: AppConfigService) => ({
            connection: {
              url: config.get('REDIS_URL', { infer: true }),
              enableOfflineQueue: role === 'consumer',
            },
            prefix: 'hookrelay',
          }),
        }),
      ],
    };
  }
}
