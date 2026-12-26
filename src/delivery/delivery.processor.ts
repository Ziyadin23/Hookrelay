import { Processor } from '@nestjs/bullmq';
import { OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DelayedError, Job } from 'bullmq';
import { postgresSqlState } from '../common/prisma-errors.js';
import { EnvironmentVariables } from '../config/env.validation.js';
import { LoggingWorkerHost } from '../queue/logging-worker-host.js';
import {
  DEFAULT_PRIORITY,
  DELIVERY_QUEUE,
  LOWEST_PRIORITY,
  DeliveryJobData,
} from '../queue/queue.constants.js';
import {
  AttemptResult,
  DeliveryAttemptService,
  EndpointBusyError,
  RateLimitedError,
  RecordFailedError,
  UnreadableSecretError,
} from './delivery-attempt.service.js';
import { recordRetryDelayMs } from './retry-policy.js';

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
        { rateLimitReservation: job.data.rateLimitReservation },
      );
    } catch (error) {
      if (error instanceof RateLimitedError) {
        // Over the endpoint's rate limit, or holding a slot that has not come
        // yet: the job keeps the reservation it was given (so it doesn't take
        // a second token) and sleeps until its slot. DelayedError tells BullMQ
        // it was rescheduled, not failed, so it uses up neither a BullMQ retry
        // nor a delivery attempt.
        await job.updateData({
          ...job.data,
          rateLimitReservation: error.reservation,
        });
        await job.moveToDelayed(Date.now() + error.retryInMs, token);
        throw new DelayedError();
      }
      if (error instanceof EndpointBusyError) {
        // The endpoint is at its concurrency limit. Put the job back to look
        // again later, the same way, but leave its data alone: this bounce took
        // no rate-limit token, and a slot the job already holds
        // (rateLimitReservation) must stay, or it would take a second token.
        //
        // It also goes one priority level down (ADR 0015), so that work nobody
        // has turned away yet is taken before it. Without this a big backlog
        // stands in front of every other application's new events. A job without
        // a level (added before jobs had one) counts as new work, so it goes to
        // the level below that, like any other.
        if (job.priority < LOWEST_PRIORITY) {
          const level = Math.max(job.priority, DEFAULT_PRIORITY);
          await job.changePriority({ priority: level + 1 });
        }
        await job.moveToDelayed(Date.now() + error.retryInMs, token);
        throw new DelayedError();
      }
      if (error instanceof RecordFailedError) {
        return this.putBackAfterRefusedRecord(job, token, error);
      }
      if (error instanceof UnreadableSecretError) {
        return this.putBackUnreadableSecret(job, token, error);
      }
      throw error;
    }
  }

  /**
   * The request went out and Postgres refused the record of it, so the delivery
   * is unchanged: still PENDING, still due. Put the job back in the queue to wait
   * and send again, for longer each time (recordRetryDelayMs). It is not failed:
   *
   * - BullMQ would run it again after a second or two, and a run starts by
   *   sending. Five tries are five sends; then `removeOnFail` drops the job and
   *   the reconciler, which only has to see "PENDING, overdue, no job", adds it
   *   back. The reconcile tick would become the retry clock, sending five
   *   webhooks every 30 seconds for as long as the refusal lasts (issue #82).
   * - A waiting job is still in Redis, so the reconciler leaves the delivery
   *   alone. Nothing here needs Postgres, so it holds when Postgres is the
   *   problem. (With Postgres down altogether nothing is sent at all: a run
   *   starts by reading the delivery.)
   * - The wait is not a BullMQ attempt (moveToDelayed skips it), so the retries
   *   BullMQ keeps for failures before the send stay whole.
   *
   * Logged as an error: until the record goes through, the delivery looks as if
   * it has not been tried, and its receiver is getting duplicates.
   */
  private async putBackAfterRefusedRecord(
    job: Job<DeliveryJobData>,
    token: string | undefined,
    error: RecordFailedError,
  ): Promise<never> {
    const recordFailures = (job.data.recordFailures ?? 0) + 1;
    const retryInMs = recordRetryDelayMs(recordFailures);
    const sqlState = postgresSqlState(error.cause);
    this.logger.error(
      {
        deliveryId: job.data.deliveryId,
        attempt: job.data.attemptNumber,
        attemptsMade: job.attemptsMade,
        recordFailures,
        retryInMs,
        ...(sqlState ? { sqlState } : {}),
        error: String(error.cause),
      },
      'attempt was sent but could not be recorded; the job waits, then sends again',
    );
    // The send used up the rate-limit slot this job may have been holding
    // (rateLimitReservation), and the next run sends again, so it takes a new one.
    await job.updateData({
      ...job.data,
      recordFailures,
      rateLimitReservation: undefined,
    });
    await job.moveToDelayed(Date.now() + retryInMs, token);
    throw new DelayedError();
  }

  /**
   * The endpoint's secret (or bot token) can't be decrypted: the configured key
   * is wrong, or the stored value is damaged. That is ours to fix, so the tenant
   * pays nothing: no delivery attempt, no dead-letter, no failure streak, and no
   * BullMQ retry. Nothing was sent. The job waits and looks again, for longer
   * each time (the pacing of a refused record), so that a wrong key doesn't make
   * the workers spin. Once the key is right, the delivery goes out.
   */
  private async putBackUnreadableSecret(
    job: Job<DeliveryJobData>,
    token: string | undefined,
    error: UnreadableSecretError,
  ): Promise<never> {
    const decryptFailures = (job.data.decryptFailures ?? 0) + 1;
    const retryInMs = recordRetryDelayMs(decryptFailures);
    this.logger.error(
      {
        deliveryId: job.data.deliveryId,
        attempt: job.data.attemptNumber,
        endpointId: error.endpointId,
        applicationId: error.applicationId,
        decryptFailures,
        retryInMs,
      },
      'the endpoint secret cannot be decrypted: check SECRETS_ENCRYPTION_KEY; nothing was sent and the job waits',
    );
    // A rate-limit slot reserved before the pause has long passed by its end.
    await job.updateData({
      ...job.data,
      decryptFailures,
      rateLimitReservation: undefined,
    });
    await job.moveToDelayed(Date.now() + retryInMs, token);
    throw new DelayedError();
  }
}
