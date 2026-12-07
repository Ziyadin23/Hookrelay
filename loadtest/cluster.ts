/**
 * Runs N API processes sharing one port (node:cluster), to measure horizontal
 * scaling on one machine. In production you'd run N containers behind a load
 * balancer instead; this is only a load-test harness.
 *
 *   API_PROCESSES=4 node loadtest/cluster.ts
 */
import cluster from 'node:cluster';

const processes = Number(process.env.API_PROCESSES ?? 4);

if (cluster.isPrimary) {
  for (let i = 0; i < processes; i++) cluster.fork();
  console.log(`started ${processes} API processes`);
  process.on('SIGTERM', () => {
    for (const worker of Object.values(cluster.workers ?? {}))
      worker?.kill('SIGTERM');
  });
} else {
  await import('../dist/main.js');
}
