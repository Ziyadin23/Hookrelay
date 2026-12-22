import { TestingModule } from '@nestjs/testing';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MaintenanceProcessor } from '../src/delivery/maintenance.processor.js';
import { HEARTBEAT_OPTIONS } from '../src/delivery/worker-health.js';
import {
  HEARTBEAT_STALE_AFTER_MS,
  heartbeatIsFresh,
} from '../src/queue/worker-heartbeat.js';
import { flushTestRedis } from './helpers/test-redis.js';
import { createTestWorker } from './helpers/test-worker.js';
import { waitFor } from './helpers/wait-for.js';

const EVERY_MS = 50;

/**
 * The worker's heartbeat, with the real worker and its real BullMQ consumers
 * booted in-process. The heartbeat file is this test's own: other workers on the
 * same machine beat on the default one, and must not make this one look alive.
 */
describe('Worker heartbeat (real worker)', () => {
  let dir: string;
  let file: string;
  let worker: TestingModule;

  beforeAll(async () => {
    await flushTestRedis();
    dir = mkdtempSync(join(tmpdir(), 'worker-heartbeat-'));
    file = join(dir, 'beat');
    worker = await createTestWorker((builder) =>
      builder
        .overrideProvider(HEARTBEAT_OPTIONS)
        .useValue({ path: file, everyMs: EVERY_MS }),
    );
  });
  afterAll(async () => {
    await worker.close();
    await flushTestRedis();
    rmSync(dir, { recursive: true, force: true });
  });

  it('beats from the moment the worker is up, and keeps beating while its queues are consumed', async () => {
    expect(heartbeatIsFresh(file)).toBe(true);

    const first = statSync(file).mtimeMs;
    await waitFor(async () => statSync(file).mtimeMs > first);
  });

  it('stops beating when one of its queues is no longer consumed, although the process is alive', async () => {
    // The consumer loop of one queue ends. BullMQ only emits an error event for
    // that, and the process carries on with nothing consuming the queue.
    await worker.get(MaintenanceProcessor).worker.close();

    const last = statSync(file).mtimeMs;
    // A beat that does not happen can only be seen by waiting for it: six intervals.
    await new Promise((resolve) => setTimeout(resolve, 6 * EVERY_MS));
    expect(statSync(file).mtimeMs).toBe(last);
    // So half a minute on, the container's health check would call it wedged.
    expect(heartbeatIsFresh(file, last + HEARTBEAT_STALE_AFTER_MS + 1)).toBe(
      false,
    );
  });
});
