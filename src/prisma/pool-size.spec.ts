import { DEFAULT_POOL_SIZE, poolSize } from './pool-size.js';

describe('poolSize', () => {
  it('uses the configured size, in either process', () => {
    expect(
      poolSize({ configured: 25, role: 'api', workerConcurrency: 50 }),
    ).toBe(25);
    expect(
      poolSize({ configured: 7, role: 'worker', workerConcurrency: 50 }),
    ).toBe(7);
  });

  it('keeps pg’s own default of 10 for the API when nothing is configured (0 = automatic)', () => {
    expect(DEFAULT_POOL_SIZE).toBe(10);
    expect(
      poolSize({ configured: 0, role: 'api', workerConcurrency: 50 }),
    ).toBe(10);
  });

  // Each job reads its delivery and later records the attempt, so a worker that
  // runs 50 jobs at once needs about 50 connections, or its jobs queue for one.
  it('sizes the worker’s pool to WORKER_CONCURRENCY when nothing is configured', () => {
    expect(
      poolSize({ configured: 0, role: 'worker', workerConcurrency: 50 }),
    ).toBe(50);
  });

  it('never gives the worker fewer than the default: the reconciler and the maintenance jobs share it', () => {
    expect(
      poolSize({ configured: 0, role: 'worker', workerConcurrency: 3 }),
    ).toBe(10);
  });
});
