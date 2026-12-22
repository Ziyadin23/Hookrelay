import { heartbeatIsFresh } from './queue/worker-heartbeat.js';

/**
 * The worker's health check: exits 0 if the worker has beaten recently, 1 if not.
 * It is the HEALTHCHECK of the worker image (see the Dockerfile and the compose
 * file), and also what an orchestrator without HEALTHCHECK support can run as an
 * exec probe: `node dist/worker-healthcheck.js`.
 *
 * It reads one file and imports nothing else of the app, so it is cheap to run
 * every few seconds and does not depend on Postgres, Redis or Nest.
 */
process.exit(heartbeatIsFresh() ? 0 : 1);
