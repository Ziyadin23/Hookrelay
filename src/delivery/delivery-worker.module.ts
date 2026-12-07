import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module.js';
import { DeliveryAttemptService } from './delivery-attempt.service.js';
import { DeliveryProcessor } from './delivery.processor.js';
import { MaintenanceProcessor } from './maintenance.processor.js';
import { Reconciler } from './reconciler.js';

/** Everything that consumes queues. Imported only by the worker process. */
@Module({
  imports: [QueueModule],
  providers: [
    DeliveryAttemptService,
    DeliveryProcessor,
    Reconciler,
    MaintenanceProcessor,
  ],
  exports: [DeliveryAttemptService, Reconciler],
})
export class DeliveryWorkerModule {}
