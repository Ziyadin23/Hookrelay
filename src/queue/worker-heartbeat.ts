import { appendFileSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Where a worker process leaves its heartbeat: a file whose modification time
 * is the time of the last beat. In the temp directory, which the unprivileged
 * user of the image can write to (mount a tmpfs there if the root filesystem is
 * read-only).
 */
export const HEARTBEAT_FILE = join(tmpdir(), 'hookrelay-worker-heartbeat');
/** How often the worker beats. */
export const HEARTBEAT_EVERY_MS = 10_000;
/**
 * A beat older than this is stale: three in a row were missed. A slow garbage
 * collection or a busy CPU can delay one beat; a worker that has missed three
 * is not slow, it is wedged.
 */
export const HEARTBEAT_STALE_AFTER_MS = 30_000;

/**
 * The worker's liveness signal: a timer in the worker process that touches a
 * file, but only while the worker is doing its job. The container's health check
 * (`node dist/worker-healthcheck.js`) asks whether the file is fresh.
 *
 * What it catches is a worker that is up but no longer working, which no one
 * would otherwise see because the process is still running:
 * - the event loop is blocked, so timers, lock renewals and I/O all stall: the
 *   timer does not fire, and the file goes stale;
 * - a BullMQ consumer loop has ended: BullMQ only emits an `error` event and
 *   carries on as a process with nothing consuming. `isAlive` says whether every
 *   queue the worker consumes still has its loop running, and the beat is
 *   skipped when it does not.
 *
 * What it deliberately does not do is ask Redis or Postgres anything. That is
 * readiness (can the worker work right now?), a different question from liveness
 * (is the worker itself alive, so that restarting would be the cure?). When a
 * dependency is down, restarting the worker fixes nothing.
 */
export class WorkerHeartbeat {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    /** Is the worker doing its job? Asked before every beat. */
    private readonly isAlive: () => boolean,
    /** What to do with a beat that failed. */
    private readonly onError: (error: unknown) => void,
    private readonly path = HEARTBEAT_FILE,
    private readonly everyMs = HEARTBEAT_EVERY_MS,
  ) {}

  /** Beats at once, so the file exists as soon as the worker is up, then on a timer. */
  start(): void {
    this.beat();
    this.timer = setInterval(() => this.beat(), this.everyMs);
    // The timer alone must never keep the process alive.
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * One beat: what the timer runs, and what a test runs on demand. It never
   * throws, so nothing can escape the timer and crash the worker: a beat that
   * fails is reported, and the next one tries again.
   */
  beat(): void {
    try {
      if (!this.isAlive()) return;
      const now = new Date();
      appendFileSync(this.path, ''); // creates the file the first time
      utimesSync(this.path, now, now);
    } catch (error) {
      this.onError(error);
    }
  }
}

/**
 * The health check's question: did the worker beat within `staleAfterMs`? No file
 * at all counts as no: the worker has not got as far as its first beat (the
 * container's start period covers that), or it cannot write one.
 */
export function heartbeatIsFresh(
  path = HEARTBEAT_FILE,
  now = Date.now(),
  staleAfterMs = HEARTBEAT_STALE_AFTER_MS,
): boolean {
  try {
    return now - statSync(path).mtimeMs <= staleAfterMs;
  } catch {
    return false;
  }
}
