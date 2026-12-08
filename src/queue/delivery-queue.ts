import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  DELIVERY_QUEUE,
  DeliveryJobData,
  deliveryJobId,
} from './queue.constants.js';

export interface EnqueueRequest extends DeliveryJobData {
  /** Wait this long before the attempt runs. Default: run now. */
  delayMs?: number;
}

/** Producer side of the deliveries queue. */
@Injectable()
export class DeliveryQueue {
  constructor(@InjectQueue(DELIVERY_QUEUE) private readonly queue: Queue) {}

  async enqueue(requests: EnqueueRequest[]): Promise<void> {
    if (requests.length === 0) return;
    await this.queue.addBulk(
      requests.map(({ delayMs, ...data }) => ({
        name: 'attempt',
        data,
        opts: { jobId: deliveryJobId(data), delay: delayMs },
      })),
    );
  }

  /** The requests whose job is not in the queue (in any state). */
  async missing(requests: DeliveryJobData[]): Promise<DeliveryJobData[]> {
    const jobs = await Promise.all(
      requests.map((request) => this.queue.getJob(deliveryJobId(request))),
    );
    return requests.filter((_request, i) => jobs[i] === undefined);
  }
}
