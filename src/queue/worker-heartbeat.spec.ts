import { jest } from '@jest/globals';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HEARTBEAT_EVERY_MS,
  HEARTBEAT_STALE_AFTER_MS,
  heartbeatIsFresh,
  WorkerHeartbeat,
} from './worker-heartbeat.js';

const EVERY_MS = 1000;

describe('WorkerHeartbeat', () => {
  let dir: string;
  let file: string;
  let alive: boolean;
  let errors: unknown[];
  let running: WorkerHeartbeat | undefined;

  const heartbeat = (path = file) => {
    running = new WorkerHeartbeat(
      () => alive,
      (error) => errors.push(error),
      path,
      EVERY_MS,
    );
    return running;
  };
  /** Makes the last beat look like it was long ago, so that a new one shows. */
  const age = () => utimesSync(file, new Date(0), new Date(0));

  beforeEach(() => {
    jest.useFakeTimers();
    dir = mkdtempSync(join(tmpdir(), 'heartbeat-'));
    file = join(dir, 'beat');
    alive = true;
    errors = [];
    running = undefined;
  });
  afterEach(() => {
    running?.stop();
    jest.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('beats at once, so the file exists as soon as the worker is up', () => {
    heartbeat().start();

    expect(heartbeatIsFresh(file)).toBe(true);
  });

  it('beats again every interval', () => {
    heartbeat().start();
    age();

    jest.advanceTimersByTime(EVERY_MS - 1);
    expect(heartbeatIsFresh(file)).toBe(false);
    jest.advanceTimersByTime(1);
    expect(heartbeatIsFresh(file)).toBe(true);
  });

  it('does not beat while the worker is not alive, and beats again once it is', () => {
    alive = false;
    heartbeat().start();

    jest.advanceTimersByTime(3 * EVERY_MS);
    expect(existsSync(file)).toBe(false);

    alive = true;
    jest.advanceTimersByTime(EVERY_MS);
    expect(heartbeatIsFresh(file)).toBe(true);
  });

  it('stops beating when it is stopped', () => {
    const beating = heartbeat();
    beating.start();
    beating.stop();
    age();

    jest.advanceTimersByTime(3 * EVERY_MS);
    expect(heartbeatIsFresh(file)).toBe(false);
  });

  it('reports a beat it could not write instead of throwing, and tries again at the next one', () => {
    const missing = join(dir, 'not-there-yet', 'beat');
    const beating = heartbeat(missing);

    expect(() => beating.start()).not.toThrow();
    expect(errors).toHaveLength(1);

    mkdirSync(join(dir, 'not-there-yet'));
    jest.advanceTimersByTime(EVERY_MS);
    expect(heartbeatIsFresh(missing)).toBe(true);
  });

  it('does not let a failing check of the worker escape the timer', () => {
    const beating = new WorkerHeartbeat(
      () => {
        throw new Error('"Worker" has not yet been initialized');
      },
      (error) => errors.push(error),
      file,
      EVERY_MS,
    );
    running = beating;

    expect(() => {
      beating.start();
      jest.advanceTimersByTime(EVERY_MS);
    }).not.toThrow();
    expect(errors).toHaveLength(2); // the first beat, and the one after an interval
    expect(existsSync(file)).toBe(false);
  });
});

describe('heartbeatIsFresh', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'heartbeat-'));
    file = join(dir, 'beat');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('is false when there is no file: the worker has not beaten at all', () => {
    expect(heartbeatIsFresh(file)).toBe(false);
  });

  it('is true up to the stale limit and false after it', () => {
    const lastBeat = 1_800_000_000_000;
    appendFileSync(file, '');
    utimesSync(file, new Date(lastBeat), new Date(lastBeat));

    expect(heartbeatIsFresh(file, lastBeat + HEARTBEAT_STALE_AFTER_MS)).toBe(
      true,
    );
    expect(
      heartbeatIsFresh(file, lastBeat + HEARTBEAT_STALE_AFTER_MS + 1),
    ).toBe(false);
  });

  it('puts up with a few missed beats before it calls the worker wedged', () => {
    // A slow garbage collection or a busy CPU can delay a beat; a worker that
    // has missed three in a row is not slow.
    expect(HEARTBEAT_STALE_AFTER_MS).toBeGreaterThanOrEqual(
      3 * HEARTBEAT_EVERY_MS,
    );
  });
});
