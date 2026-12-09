import { getQueueToken } from '@nestjs/bullmq';
import { TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { Reconciler } from '../src/delivery/reconciler.js';
import { RetentionService } from '../src/delivery/retention.js';
import {
  MAINTENANCE_QUEUE,
  RETENTION_QUEUE,
} from '../src/queue/queue.constants.js';
import { TEST_ENV } from './test-env.js';
import { flushTestRedis } from './helpers/test-redis.js';
import { createTestWorker } from './helpers/test-worker.js';
import { waitFor } from './helpers/wait-for.js';

const HOUR_MS = 60 * 60 * 1000;

/**
 * A slow retention purge must not delay the reconciler (issue #25). Both run on real
 * BullMQ workers; only the work they do is stubbed.
 */
describe('Maintenance isolation', () => {
  let worker: TestingModule;
  let reconcileTicks = 0;
  let purgeStarted = false;
  let releasePurge: () => void = () => undefined;
  const purgeHeldOpen = new Promise<void>((resolve) => {
    releasePurge = resolve;
  });

  beforeAll(async () => {
    await flushTestRedis();
    // What an older version left in Redis: an hourly cleanup scheduler on the maintenance queue.
    const legacy = new Queue(MAINTENANCE_QUEUE, {
      connection: { url: TEST_ENV.REDIS_URL },
      prefix: 'hookrelay',
    });
    try {
      await legacy.upsertJobScheduler(
        'cleanup',
        { every: HOUR_MS },
        { name: 'cleanup' },
      );
    } finally {
      await legacy.close();
    }

    worker = await createTestWorker((b) =>
      b
        .overrideProvider(Reconciler)
        .useValue({
          reconcile: () => {
            reconcileTicks += 1;
            return Promise.resolve(0);
          },
        })
        .overrideProvider(RetentionService)
        .useValue({
          purge: async () => {
            purgeStarted = true;
            await purgeHeldOpen;
            return 0;
          },
        }),
    );
  });
  afterAll(async () => {
    releasePurge(); // never leave a job running past the test, whatever failed
    await worker.close();
    await flushTestRedis();
  });

  it('still runs a reconcile tick while a purge is held open', async () => {
    await worker.get<Queue>(getQueueToken(RETENTION_QUEUE)).add('cleanup', {});
    await waitFor(() => Promise.resolve(purgeStarted)); // the purge now occupies its worker

    const before = reconcileTicks;
    await worker
      .get<Queue>(getQueueToken(MAINTENANCE_QUEUE))
      .add('reconcile', {});

    await waitFor(() => Promise.resolve(reconcileTicks > before));
    releasePurge();
  });

  it('moves the hourly cleanup scheduler to the retention queue, dropping the old one', async () => {
    const maintenance = await worker
      .get<Queue>(getQueueToken(MAINTENANCE_QUEUE))
      .getJobSchedulers();
    const retention = await worker
      .get<Queue>(getQueueToken(RETENTION_QUEUE))
      .getJobSchedulers();

    expect(maintenance.map((s) => s.key)).toEqual(['reconcile']);
    expect(retention.map((s) => [s.key, s.every])).toEqual([
      ['cleanup', HOUR_MS],
    ]);
  });
});
