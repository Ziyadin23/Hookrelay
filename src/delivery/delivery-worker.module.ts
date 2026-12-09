import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module.js';
import { TokenBucket } from '../rate-limit/token-bucket.js';
import { DeliveryAttemptService } from './delivery-attempt.service.js';
import { DeliveryProcessor } from './delivery.processor.js';
import { MaintenanceProcessor } from './maintenance.processor.js';
import { Reconciler } from './reconciler.js';
import { RetentionProcessor } from './retention.processor.js';
import { RetentionService } from './retention.js';

/** Everything that consumes queues. Imported only by the worker process. */
@Module({
  imports: [QueueModule.forRoot('consumer')],
  providers: [
    DeliveryAttemptService,
    DeliveryProcessor,
    TokenBucket,
    Reconciler,
    RetentionService,
    MaintenanceProcessor,
    RetentionProcessor,
  ],
  exports: [DeliveryAttemptService, Reconciler],
})
export class DeliveryWorkerModule {}
