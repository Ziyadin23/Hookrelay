import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  DEFAULT_PRIORITY,
  DELIVERY_QUEUE,
  DeliveryJobData,
  deliveryJobId,
} from './queue.constants.js';

export interface EnqueueRequest extends DeliveryJobData {
  /** Wait this long before the attempt runs. Default: run now. */
  delayMs?: number;
  /** BullMQ priority level (ADR 0015). Default: DEFAULT_PRIORITY. */
  priority?: number;
}

/** Producer side of the deliveries queue. */
@Injectable()
export class DeliveryQueue {
  constructor(@InjectQueue(DELIVERY_QUEUE) private readonly queue: Queue) {}

  async enqueue(requests: EnqueueRequest[]): Promise<void> {
    if (requests.length === 0) return;
    await this.queue.addBulk(
      requests.map(({ delayMs, priority = DEFAULT_PRIORITY, ...data }) => ({
        name: 'attempt',
        data,
        opts: { jobId: deliveryJobId(data), delay: delayMs, priority },
      })),
    );
  }

  /**
   * Makes this attempt's job run as soon as possible: a sleeping one is
   * promoted, a missing one is added, and one that is waiting or running already
   * is left alone (a finished job is removed, see QueueModule).
   *
   * Add first, then promote. Adding is ignored if the job exists, so a job that
   * the worker adds at this same moment, with its delay, is found and promoted
   * below. Adding only when no job was found would leave that one asleep.
   */
  async runNow(request: DeliveryJobData): Promise<void> {
    await this.enqueue([request]);
    const job = await this.queue.getJob(deliveryJobId(request));
    if (!job || !(await job.isDelayed())) return;
    try {
      await job.promote();
    } catch (error) {
      // promote() refuses a job that has just stopped being delayed.
      if (await job.isDelayed()) throw error;
    }
  }

  /** The requests whose job is not in the queue (in any state). */
  async missing(requests: DeliveryJobData[]): Promise<DeliveryJobData[]> {
    const jobs = await Promise.all(
      requests.map((request) => this.queue.getJob(deliveryJobId(request))),
    );
    return requests.filter((_request, i) => jobs[i] === undefined);
  }
}
