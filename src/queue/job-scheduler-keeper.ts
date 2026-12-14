import { Logger } from '@nestjs/common';

/** How often each worker process checks that its job schedulers still exist in Redis. */
export const SCHEDULER_CHECK_EVERY_MS = 60_000;

/** A repeating job a worker has to keep scheduled on a queue. */
export interface JobSchedulerSpec {
  /** The scheduler's id. The jobs it creates carry the same name. */
  id: string;
  everyMs: number;
}

/** The part of a BullMQ Queue the keeper uses. Narrow, so a test can fake it. */
export interface SchedulerQueue {
  readonly name: string;
  getJobScheduler(id: string): Promise<unknown>;
  upsertJobScheduler(
    id: string,
    repeat: { every: number },
    template: { name: string },
  ): Promise<unknown>;
}

/**
 * Keeps one BullMQ job scheduler alive on a queue.
 *
 * A job scheduler exists only in Redis, and each of its ticks arms the next one. If
 * Redis loses its data while the workers keep running (a restart without persistence,
 * a failover to a stale replica, a restored old snapshot), the schedule is gone and
 * nothing creates it again until a worker restarts. For the reconciler that is the
 * worst moment to stop: it is what rebuilds a wiped queue.
 *
 * So every worker process creates the scheduler at startup, then looks again every
 * SCHEDULER_CHECK_EVERY_MS and re-creates it if it has gone missing.
 *
 * - A scheduler that exists is never touched: upserting it again could move its next
 *   tick. That includes one whose interval differs from the spec: to change an
 *   interval, remove the old scheduler once so it is created with the new one.
 * - Workers don't coordinate. If several find it missing at once they all upsert it,
 *   which is harmless: there is still one scheduler.
 */
export class JobSchedulerKeeper {
  private readonly logger = new Logger(JobSchedulerKeeper.name);
  private timer: NodeJS.Timeout | undefined;
  private checking = false;

  constructor(
    private readonly queue: SchedulerQueue,
    private readonly spec: JobSchedulerSpec,
  ) {}

  /**
   * Creates the scheduler if Redis has none, then starts checking on a timer. Rejects
   * if Redis can't be used, which fails the worker's boot, as it did before the
   * keeper existed (the worker used to upsert the scheduler here).
   */
  async start(): Promise<void> {
    await this.createIfMissing();
    this.timer = setInterval(
      () => void this.ensure(),
      SCHEDULER_CHECK_EVERY_MS,
    );
    // The timer alone must never keep the process alive.
    this.timer.unref();
  }

  /** Stops the checks. One that is already waiting on Redis just finishes. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * One check: what the timer runs, and what a test runs on demand.
   *
   * It never rejects, so nothing can escape the timer as an unhandled rejection. A
   * check that fails (Redis down) is logged and the next one tries again. And it
   * skips itself while the previous check is still waiting: a worker's Redis
   * connection holds a command back while it reconnects, so a check can take
   * minutes, and the timer must not pile up more behind it.
   */
  async ensure(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    const context = { queue: this.queue.name, schedulerId: this.spec.id };
    try {
      if (await this.createIfMissing()) {
        this.logger.warn(
          context,
          'job scheduler was missing from Redis; re-created it',
        );
      }
    } catch (error) {
      this.logger.warn(
        { ...context, error: String(error) },
        'could not check the job scheduler; will try again at the next check',
      );
    } finally {
      this.checking = false;
    }
  }

  /** Returns whether it had to create the scheduler. */
  private async createIfMissing(): Promise<boolean> {
    const { id, everyMs } = this.spec;
    if (await this.queue.getJobScheduler(id)) return false;
    await this.queue.upsertJobScheduler(id, { every: everyMs }, { name: id });
    return true;
  }
}
