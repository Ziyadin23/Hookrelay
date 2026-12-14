import type { SchedulerQueue } from '../../src/queue/job-scheduler-keeper.js';

/** What the fake knows about a job scheduler (a subset of what BullMQ returns). */
export interface FakeScheduler {
  key: string;
  name: string;
  every: number;
  /** When the scheduler fires next. Every upsert arms a new one, so this changes. */
  next: number;
}

/**
 * An in-memory stand-in for the part of a BullMQ Queue that job schedulers use, for
 * unit tests. It plays Redis: a scheduler lives until Redis "loses its data", and
 * Redis can go down (calls reject) or hang (calls are parked and never answer, as
 * ioredis does with a command sent while it is reconnecting).
 */
export class FakeSchedulerQueue implements SchedulerQueue {
  readonly name = 'fake';
  private readonly schedulers = new Map<string, FakeScheduler>();
  private armedTicks = 0;
  private down: Error | undefined;
  private gate: Promise<void> | undefined;
  private openGate: () => void = () => undefined;
  private parked = 0;

  async getJobScheduler(id: string): Promise<FakeScheduler | undefined> {
    await this.reachRedis();
    return this.schedulers.get(id);
  }

  async upsertJobScheduler(
    id: string,
    repeat: { every: number },
    template: { name: string },
  ): Promise<void> {
    await this.reachRedis();
    this.schedulers.set(id, {
      key: id,
      name: template.name,
      every: repeat.every,
      next: ++this.armedTicks,
    });
  }

  async removeJobScheduler(id: string): Promise<boolean> {
    await this.reachRedis();
    return this.schedulers.delete(id);
  }

  /** Redis lost its data: a restart without persistence, a failover, FLUSHDB. */
  loseData(): void {
    this.schedulers.clear();
  }

  /** Redis is unreachable: every call rejects with `error` until `reconnect()`. */
  disconnect(error = new Error('Connection is closed.')): void {
    this.down = error;
  }

  reconnect(): void {
    this.down = undefined;
  }

  /** Redis stops answering: calls wait, and are not lost, until `answerParkedCalls()`. */
  stopAnswering(): void {
    this.gate = new Promise<void>((resolve) => {
      this.openGate = resolve;
    });
  }

  answerParkedCalls(): void {
    this.openGate();
    this.gate = undefined;
  }

  /** How many calls are waiting for an answer that is not coming yet. */
  get parkedCalls(): number {
    return this.parked;
  }

  private async reachRedis(): Promise<void> {
    if (this.down) throw this.down;
    const gate = this.gate;
    if (gate) {
      this.parked++;
      try {
        await gate;
      } finally {
        this.parked--;
      }
    }
  }
}
