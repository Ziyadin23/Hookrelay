import { Processor } from '@nestjs/bullmq';
import { OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DelayedError, Job } from 'bullmq';
import { EnvironmentVariables } from '../config/env.validation.js';
import { LoggingWorkerHost } from '../queue/logging-worker-host.js';
import { DELIVERY_QUEUE, DeliveryJobData } from '../queue/queue.constants.js';
import {
  AttemptResult,
  DeliveryAttemptService,
  EndpointBusyError,
  RateLimitedError,
} from './delivery-attempt.service.js';

/** Consumes the deliveries queue: each job is one attempt. */
@Processor(DELIVERY_QUEUE)
export class DeliveryProcessor
  extends LoggingWorkerHost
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

  async process(
    job: Job<DeliveryJobData>,
    token?: string,
  ): Promise<AttemptResult> {
    try {
      return await this.attempts.attempt(
        job.data.deliveryId,
        job.data.attemptNumber,
        { rateLimitReserved: job.data.rateLimitReserved },
      );
    } catch (error) {
      if (error instanceof RateLimitedError) {
        // Over the endpoint's rate limit: a token is reserved for this job, so
        // put it back to run when that token exists, and mark it so it doesn't
        // take a second one. DelayedError tells BullMQ it was rescheduled, not
        // failed, so it uses up neither a BullMQ retry nor a delivery attempt.
        await job.updateData({ ...job.data, rateLimitReserved: true });
        await job.moveToDelayed(Date.now() + error.retryInMs, token);
        throw new DelayedError();
      }
      if (error instanceof EndpointBusyError) {
        // The endpoint is at its concurrency limit. Put the job back to look
        // again later, the same way, but leave its data alone: this bounce took
        // no rate-limit token, and one the job already holds (rateLimitReserved)
        // must stay marked, or it would take a second.
        await job.moveToDelayed(Date.now() + error.retryInMs, token);
        throw new DelayedError();
      }
      throw error;
    }
  }
}
