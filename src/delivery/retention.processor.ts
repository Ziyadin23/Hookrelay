import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { OnApplicationBootstrap } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { RETENTION_QUEUE } from '../queue/queue.constants.js';
import { RetentionService } from './retention.js';

export const CLEANUP_EVERY_MS = 60 * 60 * 1000;

/**
 * Runs the hourly retention purge. It has a queue (and worker) of its own because a big purge
 * can take minutes; on the maintenance queue it would delay every reconcile tick behind it.
 */
@Processor(RETENTION_QUEUE)
export class RetentionProcessor
  extends WorkerHost
  implements OnApplicationBootstrap
{
  constructor(
    @InjectQueue(RETENTION_QUEUE) private readonly queue: Queue,
    private readonly retention: RetentionService,
  ) {
    super();
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      'cleanup',
      { every: CLEANUP_EVERY_MS },
      { name: 'cleanup' },
    );
  }

  async process(job: Job): Promise<number | undefined> {
    if (job.name === 'cleanup') return this.retention.purge();
    return undefined;
  }
}
