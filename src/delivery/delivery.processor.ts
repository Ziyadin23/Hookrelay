import { Processor, WorkerHost } from '@nestjs/bullmq';
import { OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job } from 'bullmq';
import { EnvironmentVariables } from '../config/env.validation.js';
import { DELIVERY_QUEUE, DeliveryJobData } from '../queue/queue.constants.js';
import {
  AttemptResult,
  DeliveryAttemptService,
} from './delivery-attempt.service.js';

/** Consumes the deliveries queue: each job is one attempt. */
@Processor(DELIVERY_QUEUE)
export class DeliveryProcessor
  extends WorkerHost
  implements OnApplicationBootstrap
{
  constructor(
    private readonly attempts: DeliveryAttemptService,
    private readonly config: ConfigService<EnvironmentVariables, true>,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    // @Processor options are fixed at import time, so apply the env value here.
    this.worker.concurrency = this.config.get('WORKER_CONCURRENCY', {
      infer: true,
    });
  }

  process(job: Job<DeliveryJobData>): Promise<AttemptResult> {
    return this.attempts.attempt(job.data.deliveryId, job.data.attemptNumber);
  }
}
