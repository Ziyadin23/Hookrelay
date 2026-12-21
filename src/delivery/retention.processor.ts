import { InjectQueue, Processor } from '@nestjs/bullmq';
import { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { JobSchedulerKeeper } from '../queue/job-scheduler-keeper.js';
import { LoggingWorkerHost } from '../queue/logging-worker-host.js';
import { RETENTION_QUEUE } from '../queue/queue.constants.js';
import { RetentionService } from './retention.js';

export const CLEANUP_EVERY_MS = 60 * 60 * 1000;

/**
 * Runs the hourly retention purge. It has a queue (and worker) of its own because a big purge
 * can take minutes; on the maintenance queue it would delay every reconcile tick behind it.
 *
 * Like the reconciler's, its scheduler lives only in Redis, so a JobSchedulerKeeper creates it
 * at startup and re-creates it if Redis loses its data.
 */
@Processor(RETENTION_QUEUE)
export class RetentionProcessor
  extends LoggingWorkerHost
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly scheduler: JobSchedulerKeeper;

  constructor(
    @InjectQueue(RETENTION_QUEUE) queue: Queue,
    private readonly retention: RetentionService,
  ) {
    super();
    this.scheduler = new JobSchedulerKeeper(queue, {
      id: 'cleanup',
      everyMs: CLEANUP_EVERY_MS,
    });
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.scheduler.start();
  }

  onModuleDestroy(): void {
    this.scheduler.stop();
  }

  /** One check that the scheduler exists, the same one the timer runs. For tests. */
  ensureSchedulers(): Promise<void> {
    return this.scheduler.ensure();
  }

  async process(job: Job): Promise<number | undefined> {
    if (job.name === 'cleanup') return this.retention.purge();
    return undefined;
  }
}
