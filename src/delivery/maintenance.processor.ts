import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { OnApplicationBootstrap } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { MAINTENANCE_QUEUE } from '../queue/queue.constants.js';
import { Reconciler } from './reconciler.js';

export const RECONCILE_EVERY_MS = 30_000;

/**
 * Runs the reconciler on a BullMQ job scheduler. With several worker processes, BullMQ makes
 * sure each tick runs on only one of them. Nothing slow may share this queue (its worker runs
 * one job at a time): the retention purge has its own, see RetentionProcessor.
 */
@Processor(MAINTENANCE_QUEUE)
export class MaintenanceProcessor
  extends WorkerHost
  implements OnApplicationBootstrap
{
  constructor(
    @InjectQueue(MAINTENANCE_QUEUE) private readonly queue: Queue,
    private readonly reconciler: Reconciler,
  ) {
    super();
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      'reconcile',
      { every: RECONCILE_EVERY_MS },
      { name: 'reconcile' },
    );
    // Older versions scheduled the retention cleanup here. Their scheduler lives in Redis and
    // would keep adding jobs (that this processor now ignores), so remove it. No-op if absent.
    await this.queue.removeJobScheduler('cleanup');
  }

  async process(job: Job): Promise<number | undefined> {
    if (job.name === 'reconcile') return this.reconciler.reconcile();
    return undefined;
  }
}
