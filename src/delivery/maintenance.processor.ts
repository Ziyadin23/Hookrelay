import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { OnApplicationBootstrap } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { MAINTENANCE_QUEUE } from '../queue/queue.constants.js';
import { Reconciler } from './reconciler.js';

export const RECONCILE_EVERY_MS = 30_000;

/**
 * Runs the reconciler on a BullMQ job scheduler. With several worker processes,
 * BullMQ makes sure each tick runs on only one of them.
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
  }

  async process(job: Job): Promise<number | undefined> {
    if (job.name === 'reconcile') return this.reconciler.reconcile();
    return undefined;
  }
}
