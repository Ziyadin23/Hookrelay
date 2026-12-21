import { OnWorkerEvent, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';

/**
 * A queue consumer whose BullMQ worker reports to our logger.
 *
 * BullMQ announces problems as events on its worker. With nobody listening, an
 * `error` (a broken Redis connection, say) is printed with console.error as raw
 * text, outside the structured logs, and a job that failed or stalled is not
 * reported at all. Every processor extends this, so every queue's worker logs
 * the same way, with the queue's name on each line.
 *
 * Only what BullMQ alone knows is logged here. What a processor knows about its
 * own jobs (which delivery, which attempt) it logs itself.
 */
export abstract class LoggingWorkerHost extends WorkerHost {
  protected readonly logger = new Logger(this.constructor.name);

  /** The worker itself has a problem (e.g. its Redis connection broke); not a job's failure. */
  @OnWorkerEvent('error')
  onWorkerError(error: Error): void {
    this.logger.error(
      { queue: this.worker.name, error: String(error) },
      'queue worker error',
    );
  }

  /**
   * A job threw. BullMQ runs it again unless it is out of attempts, and then
   * `removeOnFail` drops it. `job` is undefined when it stalled too often and
   * was dropped before this event.
   */
  @OnWorkerEvent('failed')
  onJobFailed(job: Job | undefined, error: Error): void {
    const attempts = job?.opts.attempts ?? 1;
    const context = {
      queue: this.worker.name,
      jobId: job?.id,
      attemptsMade: job?.attemptsMade,
      attempts,
      error: String(error),
    };
    if (job !== undefined && job.attemptsMade < attempts) {
      this.logger.warn(context, 'job failed; BullMQ will retry it');
    } else {
      this.logger.error(context, 'job failed; out of retries');
    }
  }

  /** The worker stopped renewing a job's lock (it died, or was blocked); BullMQ puts the job back in the queue. */
  @OnWorkerEvent('stalled')
  onJobStalled(jobId: string): void {
    this.logger.warn(
      { queue: this.worker.name, jobId },
      'job stalled; BullMQ puts it back in the queue',
    );
  }
}
