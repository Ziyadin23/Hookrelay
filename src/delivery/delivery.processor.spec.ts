import { jest } from '@jest/globals';
import type { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import type { EnvironmentVariables } from '../config/env.validation.js';
import type { DeliveryJobData } from '../queue/queue.constants.js';
import {
  type DeliveryAttemptService,
  RecordFailedError,
} from './delivery-attempt.service.js';
import { DeliveryProcessor } from './delivery.processor.js';

/**
 * What the processor does with a job whose request went out but whose record
 * Postgres refused. The queue (Redis) is faked; test/reliability.e2e-spec.ts
 * runs the same thing against real Postgres and Redis.
 */
describe('DeliveryProcessor, when the record is refused after the send', () => {
  const refused = new RecordFailedError(new Error('read-only transaction'));

  const processorFailingWith = (error: Error) =>
    new DeliveryProcessor(
      {
        attempt: () => Promise.reject(error),
      } as unknown as DeliveryAttemptService,
      {} as ConfigService<EnvironmentVariables, true>,
    );

  const fakeJob = (data: DeliveryJobData) => {
    const job = {
      data,
      attemptsMade: 0,
      updateData: jest.fn(async (updated: DeliveryJobData) => {
        job.data = updated;
      }),
      moveToDelayed: jest.fn(async () => undefined),
    };
    return job;
  };

  let logError: ReturnType<typeof spyOnLoggerError>;
  const spyOnLoggerError = () =>
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  beforeEach(() => {
    logError = spyOnLoggerError();
  });
  afterEach(() => {
    logError.mockRestore();
  });

  it('puts the job back in the queue to wait, not as a failure BullMQ would retry', async () => {
    const job = fakeJob({ deliveryId: 'd1', attemptNumber: 2 });
    const before = Date.now();

    // DelayedError is what tells BullMQ the job was rescheduled, not failed.
    await expect(
      processorFailingWith(refused).process(
        job as unknown as Job<DeliveryJobData>,
        'lock-token',
      ),
    ).rejects.toBeInstanceOf(DelayedError);

    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    const [runAt, token] = job.moveToDelayed.mock.calls[0] as unknown as [
      number,
      string,
    ];
    expect(token).toBe('lock-token');
    expect(runAt - before).toBeGreaterThanOrEqual(2_500); // half of the first 5s
    expect(runAt - before).toBeLessThan(5_500); // under the first 5s, plus the time taken
  });

  it('counts the failure in the job, so the next wait is longer', async () => {
    const job = fakeJob({ deliveryId: 'd1', attemptNumber: 1 });
    const processor = processorFailingWith(refused);
    const run = () =>
      processor
        .process(job as unknown as Job<DeliveryJobData>, 'token')
        .catch(() => undefined);

    await run();
    expect(job.data.recordFailures).toBe(1);
    await run();
    expect(job.data.recordFailures).toBe(2);
    const [secondRunAt] = job.moveToDelayed.mock.calls[1] as unknown as [
      number,
    ];
    expect(secondRunAt - Date.now()).toBeGreaterThan(4_000); // half of the second 10s, less the time taken
  });

  it('gives back a rate-limit token the send has used up, so the next send takes a new one', async () => {
    const job = fakeJob({
      deliveryId: 'd1',
      attemptNumber: 1,
      rateLimitReserved: true,
    });

    await processorFailingWith(refused)
      .process(job as unknown as Job<DeliveryJobData>, 'token')
      .catch(() => undefined);

    expect(job.data).toEqual({
      deliveryId: 'd1',
      attemptNumber: 1,
      recordFailures: 1,
      rateLimitReserved: false,
    });
  });

  it('logs it as an error, with the delivery, the attempt and what Postgres said', async () => {
    const job = fakeJob({ deliveryId: 'd1', attemptNumber: 3 });

    await processorFailingWith(refused)
      .process(job as unknown as Job<DeliveryJobData>, 'token')
      .catch(() => undefined);

    expect(logError).toHaveBeenCalledTimes(1);
    const [context, message] = logError.mock.calls[0];
    expect(String(message)).toContain('could not be recorded');
    expect(context).toMatchObject({
      deliveryId: 'd1',
      attempt: 3,
      attemptsMade: 0,
      recordFailures: 1,
      error: 'Error: read-only transaction',
    });
  });

  it('leaves any other failure to BullMQ: it is rethrown untouched, nothing is put back', async () => {
    const job = fakeJob({ deliveryId: 'd1', attemptNumber: 1 });
    const redisDown = new Error('Redis is down');

    await expect(
      processorFailingWith(redisDown).process(
        job as unknown as Job<DeliveryJobData>,
        'token',
      ),
    ).rejects.toBe(redisDown);

    expect(job.updateData).not.toHaveBeenCalled();
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });
});
