import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { FakeSchedulerQueue } from '../../test/helpers/fake-scheduler-queue.js';
import { JobSchedulerKeeper } from './job-scheduler-keeper.js';

/**
 * What the keeper does to a queue's job scheduler. The queue is the boundary
 * (Redis), so a fake plays it here; test/scheduler-recovery.e2e-spec.ts runs the
 * same behavior against a real Redis.
 */
describe('JobSchedulerKeeper', () => {
  const EVERY_MS = 30_000;
  /** The design: every worker looks again once a minute. */
  const CHECK_EVERY_MS = 60_000;
  let queue: FakeSchedulerQueue;
  let keeper: JobSchedulerKeeper;
  let warn: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    jest.useFakeTimers();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    queue = new FakeSchedulerQueue();
    keeper = new JobSchedulerKeeper(queue, {
      id: 'reconcile',
      everyMs: EVERY_MS,
    });
  });
  afterEach(() => {
    warn.mockRestore();
    jest.useRealTimers();
  });

  it('creates the scheduler at startup when Redis has none, without a warning', async () => {
    await keeper.start();

    expect(await queue.getJobScheduler('reconcile')).toMatchObject({
      name: 'reconcile',
      every: EVERY_MS,
    });
    expect(warn).not.toHaveBeenCalled(); // normal on a fresh Redis
  });

  it('leaves a scheduler that exists alone: upserting it again could move its next tick', async () => {
    await keeper.start();
    const before = await queue.getJobScheduler('reconcile');

    await keeper.ensure();

    expect(await queue.getJobScheduler('reconcile')).toEqual(before);
  });

  it('re-creates a scheduler that Redis lost, at the next check, and warns', async () => {
    await keeper.start();
    queue.loseData();

    await jest.advanceTimersByTimeAsync(CHECK_EVERY_MS - 1);
    expect(await queue.getJobScheduler('reconcile')).toBeUndefined(); // not yet

    await jest.advanceTimersByTimeAsync(1);
    expect(await queue.getJobScheduler('reconcile')).toMatchObject({
      every: EVERY_MS,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ schedulerId: 'reconcile' }),
      expect.stringContaining('re-created'),
    );
  });

  it('survives a check that fails because Redis is down, and tries again at the next one', async () => {
    await keeper.start();
    queue.loseData();
    queue.disconnect();

    await jest.advanceTimersByTimeAsync(CHECK_EVERY_MS); // this check fails
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        schedulerId: 'reconcile',
        error: expect.stringContaining('Connection is closed'),
      }),
      expect.stringContaining('will try again'),
    );

    queue.reconnect();
    await jest.advanceTimersByTimeAsync(CHECK_EVERY_MS); // Redis is back: this one heals
    expect(await queue.getJobScheduler('reconcile')).toMatchObject({
      every: EVERY_MS,
    });
  });

  it('never rejects when it is asked to check, so a failure cannot escape a timer', async () => {
    queue.disconnect();

    await expect(keeper.ensure()).resolves.toBeUndefined();
  });

  it('does not start another check while the previous one is still waiting on Redis', async () => {
    await keeper.start();
    queue.loseData();
    queue.stopAnswering();

    await jest.advanceTimersByTimeAsync(CHECK_EVERY_MS); // a check starts, and waits
    await jest.advanceTimersByTimeAsync(3 * CHECK_EVERY_MS); // three more intervals pass
    expect(queue.parkedCalls).toBe(1); // still only the first check's call

    queue.answerParkedCalls(); // Redis answers: that check finishes, and heals
    await jest.advanceTimersByTimeAsync(1);
    expect(await queue.getJobScheduler('reconcile')).toBeDefined();

    queue.loseData(); // and checking carries on afterwards
    await jest.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect(await queue.getJobScheduler('reconcile')).toBeDefined();
  });

  it('stops checking, and leaves no timer behind, once it is stopped', async () => {
    await keeper.start();
    keeper.stop();
    queue.loseData();

    await jest.advanceTimersByTimeAsync(5 * CHECK_EVERY_MS);

    expect(await queue.getJobScheduler('reconcile')).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not keep the process alive just to check', async () => {
    const setIntervalSpy = jest.spyOn(globalThis, 'setInterval');
    try {
      await keeper.start();

      const timer = setIntervalSpy.mock.results[0].value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });
});
