/** pg's own default, and what the API keeps when nothing is configured. */
export const DEFAULT_POOL_SIZE = 10;

/**
 * How many database connections one process may hold open.
 *
 * `configured` is DATABASE_POOL_SIZE; 0 means "automatic". The API keeps pg's
 * default of 10. The worker follows WORKER_CONCURRENCY, because every job it
 * runs reads its delivery and later records the attempt: with more jobs than
 * connections they queue inside the process for one, and the load test
 * (docs/perf/db-pool.md) measured the cost, about a third of the deliveries per
 * second at 50 jobs on 10 connections. The floor of 10 leaves room for the
 * reconciler and the maintenance jobs, which share the worker's pool.
 */
export function poolSize(options: {
  configured: number;
  role: 'api' | 'worker';
  workerConcurrency: number;
}): number {
  if (options.configured > 0) return options.configured;
  return options.role === 'worker'
    ? Math.max(DEFAULT_POOL_SIZE, options.workerConcurrency)
    : DEFAULT_POOL_SIZE;
}
