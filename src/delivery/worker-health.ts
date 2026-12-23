import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import {
  HEARTBEAT_EVERY_MS,
  HEARTBEAT_FILE,
  WorkerHeartbeat,
} from '../queue/worker-heartbeat.js';
import { DeliveryProcessor } from './delivery.processor.js';
import { MaintenanceProcessor } from './maintenance.processor.js';
import { RetentionProcessor } from './retention.processor.js';

export interface HeartbeatOptions {
  path: string;
  everyMs: number;
}

/** Where and how often the worker beats. A provider, so that a test can use a file of its own. */
export const HEARTBEAT_OPTIONS = Symbol('HEARTBEAT_OPTIONS');
export const DEFAULT_HEARTBEAT_OPTIONS: HeartbeatOptions = {
  path: HEARTBEAT_FILE,
  everyMs: HEARTBEAT_EVERY_MS,
};

/**
 * Runs the worker's heartbeat (see WorkerHeartbeat): the worker beats while every
 * queue it consumes still has its BullMQ loop running, so that the container's
 * health check notices a worker that is up but not working.
 */
@Injectable()
export class WorkerHealth implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorkerHealth.name);
  private heartbeat: WorkerHeartbeat | undefined;

  constructor(
    private readonly deliveries: DeliveryProcessor,
    private readonly maintenance: MaintenanceProcessor,
    private readonly retention: RetentionProcessor,
    @Inject(HEARTBEAT_OPTIONS) private readonly options: HeartbeatOptions,
  ) {}

  /** Not earlier: BullMQ creates the consumers in onModuleInit, and `worker` throws before that. */
  onApplicationBootstrap(): void {
    const consumers = [this.deliveries, this.maintenance, this.retention];
    this.heartbeat = new WorkerHeartbeat(
      () => consumers.every((consumer) => consumer.worker.isRunning()),
      (error) =>
        this.logger.warn(
          { error: String(error), path: this.options.path },
          'could not write the worker heartbeat',
        ),
      this.options.path,
      this.options.everyMs,
    );
    this.heartbeat.start();
  }

  onModuleDestroy(): void {
    this.heartbeat?.stop();
  }
}
