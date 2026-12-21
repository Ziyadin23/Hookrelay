import { InjectQueue, Processor } from '@nestjs/bullmq';
import { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { JobSchedulerKeeper } from '../queue/job-scheduler-keeper.js';
import { LoggingWorkerHost } from '../queue/logging-worker-host.js';
import { MAINTENANCE_QUEUE } from '../queue/queue.constants.js';
import { Reconciler } from './reconciler.js';

export const RECONCILE_EVERY_MS = 30_000;

/**
 * Runs the reconciler on a BullMQ job scheduler. With several worker processes, BullMQ makes
 * sure each tick runs on only one of them. Nothing slow may share this queue (its worker runs
 * one job at a time): the retention purge has its own, see RetentionProcessor.
 *
 * The scheduler lives only in Redis, so if Redis loses its data it is gone, and the reconciler
 * with it. A JobSchedulerKeeper creates it at startup and re-creates it if it goes missing.
 */
@Processor(MAINTENANCE_QUEUE)
export class MaintenanceProcessor
  extends LoggingWorkerHost
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly scheduler: JobSchedulerKeeper;

  constructor(
    @InjectQueue(MAINTENANCE_QUEUE) private readonly queue: Queue,
    private readonly reconciler: Reconciler,
  ) {
    super();
    this.scheduler = new JobSchedulerKeeper(queue, {
      id: 'reconcile',
      everyMs: RECONCILE_EVERY_MS,
    });
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.scheduler.start();
    // Older versions scheduled the retention cleanup here. Their scheduler lives in Redis and
    // would keep adding jobs (that this processor now ignores), so remove it. No-op if absent.
    await this.queue.removeJobScheduler('cleanup');
  }

  onModuleDestroy(): void {
    this.scheduler.stop();
  }

  /** One check that the scheduler exists, the same one the timer runs. For tests. */
  ensureSchedulers(): Promise<void> {
    return this.scheduler.ensure();
  }

  async process(job: Job): Promise<number | undefined> {
    if (job.name === 'reconcile') return this.reconciler.reconcile();
    return undefined;
  }
}
