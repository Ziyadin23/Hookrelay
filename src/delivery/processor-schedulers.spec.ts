import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { FakeSchedulerQueue } from '../../test/helpers/fake-scheduler-queue.js';
import { MaintenanceProcessor } from './maintenance.processor.js';
import type { Reconciler } from './reconciler.js';
import type { RetentionService } from './retention.js';
import { RetentionProcessor } from './retention.processor.js';

/**
 * Each processor keeps the job scheduler of its own queue alive. The queue (Redis)
 * is faked; the keeper's own rules are in job-scheduler-keeper.spec.ts, and
 * test/scheduler-recovery.e2e-spec.ts runs this against a real Redis.
 */
describe.each([
  {
    name: 'MaintenanceProcessor',
    schedulerId: 'reconcile',
    everyMs: 30_000,
    create: (queue: Queue) => new MaintenanceProcessor(queue, {} as Reconciler),
  },
  {
    name: 'RetentionProcessor',
    schedulerId: 'cleanup',
    everyMs: 60 * 60 * 1000,
    create: (queue: Queue) =>
      new RetentionProcessor(queue, {} as RetentionService),
  },
])('$name', ({ schedulerId, everyMs, create }) => {
  const ONE_MINUTE_MS = 60_000;
  let queue: FakeSchedulerQueue;
  let processor: MaintenanceProcessor | RetentionProcessor;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    queue = new FakeSchedulerQueue();
    processor = create(queue as unknown as Queue);
  });
  afterEach(() => {
    processor.onModuleDestroy();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('creates its scheduler at startup', async () => {
    await processor.onApplicationBootstrap();

    expect(await queue.getJobScheduler(schedulerId)).toMatchObject({
      name: schedulerId,
      every: everyMs,
    });
  });

  it('creates it again every minute if Redis has lost it', async () => {
    await processor.onApplicationBootstrap();
    queue.loseData();

    await jest.advanceTimersByTimeAsync(ONE_MINUTE_MS);

    expect(await queue.getJobScheduler(schedulerId)).toBeDefined();
  });

  it('can be asked to check at once', async () => {
    await processor.onApplicationBootstrap();
    queue.loseData();

    await processor.ensureSchedulers();

    expect(await queue.getJobScheduler(schedulerId)).toBeDefined();
  });

  it('stops checking at shutdown', async () => {
    await processor.onApplicationBootstrap();
    processor.onModuleDestroy();
    queue.loseData();

    await jest.advanceTimersByTimeAsync(5 * ONE_MINUTE_MS);

    expect(await queue.getJobScheduler(schedulerId)).toBeUndefined();
  });
});
