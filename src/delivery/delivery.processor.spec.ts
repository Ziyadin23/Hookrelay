import { jest } from '@jest/globals';
import type { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import type { EnvironmentVariables } from '../config/env.validation.js';
import type { DeliveryJobData } from '../queue/queue.constants.js';
import {
  type DeliveryAttemptService,
  EndpointBusyError,
  RateLimitedError,
  RecordFailedError,
  UnreadableSecretError,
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

  it('forgets the rate-limit slot the send has used up, so the next send takes a new one', async () => {
    const job = fakeJob({
      deliveryId: 'd1',
      attemptNumber: 1,
      rateLimitReservation: { rate: 5, until: Date.now() },
    });

    await processorFailingWith(refused)
      .process(job as unknown as Job<DeliveryJobData>, 'token')
      .catch(() => undefined);

    expect(job.data).toEqual({
      deliveryId: 'd1',
      attemptNumber: 1,
      recordFailures: 1,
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

/**
 * What the processor does with a job that has to wait for its endpoint: the
 * service decides how long and with which reservation, the processor keeps the
 * job's data and its place in the queue. The queue is faked here; the waiting
 * itself is tested against a real queue in test/reliability.e2e-spec.ts.
 */
describe('DeliveryProcessor, when the job has to wait for its endpoint', () => {
  const reservation = { rate: 2, until: Date.now() + 30_000 };

  const processorWith = (attempt: () => Promise<never>) =>
    new DeliveryProcessor(
      { attempt } as unknown as DeliveryAttemptService,
      {} as ConfigService<EnvironmentVariables, true>,
    );

  const fakeJob = (data: DeliveryJobData) => {
    const job = {
      data,
      updateData: jest.fn(async (updated: DeliveryJobData) => {
        job.data = updated;
      }),
      moveToDelayed: jest.fn(async () => undefined),
    };
    return job;
  };

  it('keeps the reservation the service hands back and sleeps until its slot', async () => {
    const job = fakeJob({ deliveryId: 'd1', attemptNumber: 1 });
    const before = Date.now();

    // The slot is 30 s away: the job sleeps until it, in one piece.
    await expect(
      processorWith(() =>
        Promise.reject(new RateLimitedError(30_000, reservation)),
      ).process(job as unknown as Job<DeliveryJobData>, 'lock-token'),
    ).rejects.toBeInstanceOf(DelayedError);

    expect(job.data.rateLimitReservation).toEqual(reservation);
    const [runAt, token] = job.moveToDelayed.mock.calls[0] as unknown as [
      number,
      string,
    ];
    expect(token).toBe('lock-token');
    expect(runAt - before).toBeGreaterThanOrEqual(30_000);
    expect(runAt - before).toBeLessThan(30_500);
  });

  it('hands the reservation a job holds to the service on its next run', async () => {
    const attempt = jest.fn(async () => 'succeeded' as const);
    const job = fakeJob({
      deliveryId: 'd1',
      attemptNumber: 2,
      rateLimitReservation: reservation,
    });

    await new DeliveryProcessor(
      { attempt } as unknown as DeliveryAttemptService,
      {} as ConfigService<EnvironmentVariables, true>,
    ).process(job as unknown as Job<DeliveryJobData>, 'token');

    expect(attempt).toHaveBeenCalledWith('d1', 2, {
      rateLimitReservation: reservation,
    });
  });

  it('puts a job back for a busy endpoint without touching its data, so it keeps its reservation', async () => {
    const job = fakeJob({
      deliveryId: 'd1',
      attemptNumber: 1,
      rateLimitReservation: reservation,
    });

    await expect(
      processorWith(() => Promise.reject(new EndpointBusyError(4_000))).process(
        job as unknown as Job<DeliveryJobData>,
        'token',
      ),
    ).rejects.toBeInstanceOf(DelayedError);

    expect(job.updateData).not.toHaveBeenCalled();
    expect(job.data.rateLimitReservation).toEqual(reservation);
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
  });
});

/**
 * A secret that can't be decrypted: our fault, so the job waits (like a refused
 * record) without using a delivery attempt or a BullMQ retry.
 */
describe('DeliveryProcessor, when the endpoint secret cannot be decrypted', () => {
  const unreadable = new UnreadableSecretError('app_1', 'ep_1');

  const process = (job: unknown, token = 'token') =>
    new DeliveryProcessor(
      {
        attempt: () => Promise.reject(unreadable),
      } as unknown as DeliveryAttemptService,
      {} as ConfigService<EnvironmentVariables, true>,
    )
      .process(job as Job<DeliveryJobData>, token)
      .catch((error: unknown) => error);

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

  let logError: jest.SpiedFunction<Logger['error']>;
  beforeEach(() => {
    logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    logError.mockRestore();
  });

  it('puts the job back to wait, longer each time, and drops its rate-limit slot', async () => {
    const job = fakeJob({
      deliveryId: 'd1',
      attemptNumber: 3,
      rateLimitReservation: { rate: 5, until: Date.now() },
    });
    const waits: number[] = [];

    for (let i = 0; i < 3; i++) {
      const before = Date.now();
      expect(await process(job, 'lock-token')).toBeInstanceOf(DelayedError);
      const [runAt, token] = job.moveToDelayed.mock.calls[i] as unknown as [
        number,
        string,
      ];
      expect(token).toBe('lock-token');
      waits.push(runAt - before);
    }

    expect(job.data).toEqual({
      deliveryId: 'd1',
      attemptNumber: 3,
      decryptFailures: 3,
    });
    // Between half of and all of 5 s, 10 s, 20 s.
    expect(waits[0]).toBeGreaterThanOrEqual(2_500);
    expect(waits[1]).toBeGreaterThanOrEqual(5_000);
    expect(waits[2]).toBeGreaterThanOrEqual(10_000);
    expect(waits[2]).toBeLessThan(20_500);
  });

  it('logs ids only', async () => {
    await process(fakeJob({ deliveryId: 'd1', attemptNumber: 1 }));

    expect(logError).toHaveBeenCalledTimes(1);
    const [context, message] = logError.mock.calls[0];
    expect(context).toEqual({
      deliveryId: 'd1',
      attempt: 1,
      endpointId: 'ep_1',
      applicationId: 'app_1',
      decryptFailures: 1,
      retryInMs: expect.any(Number),
    });
    expect(String(message)).toContain('cannot be decrypted');
    expect(String(message)).toContain('SECRETS_ENCRYPTION_KEY');
  });
});

/**
 * A job that finds its endpoint full goes one priority level down, to 10 at most
 * (ADR 0015). The queue is faked; test/backlog-priority.e2e-spec.ts uses a real one.
 */
describe('DeliveryProcessor, the priority level of a job it puts back', () => {
  const putBack = async (error: Error, priority: number) => {
    const job = {
      data: { deliveryId: 'd1', attemptNumber: 1 },
      attemptsMade: 0,
      priority,
      changePriority: jest.fn(async () => undefined),
      updateData: jest.fn(async () => undefined),
      moveToDelayed: jest.fn(async () => undefined),
    };
    const processor = new DeliveryProcessor(
      {
        attempt: () => Promise.reject(error),
      } as unknown as DeliveryAttemptService,
      {} as ConfigService<EnvironmentVariables, true>,
    );
    await expect(
      processor.process(job as unknown as Job<DeliveryJobData>, 'token'),
    ).rejects.toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    return job;
  };

  let logError: jest.SpiedFunction<Logger['error']>;
  beforeEach(() => {
    logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    logError.mockRestore();
  });

  it.each([
    [0, 2], // added before jobs had levels: counts as new work, level 1
    [1, 2],
    [9, 10],
  ])(
    'moves a job that found its endpoint full from level %i to %i',
    async (from, to) => {
      const job = await putBack(new EndpointBusyError(4_000), from);

      expect(job.changePriority).toHaveBeenCalledWith({ priority: to });
    },
  );

  it('leaves a job at level 10 where it is, without asking the queue', async () => {
    const job = await putBack(new EndpointBusyError(4_000), 10);

    expect(job.changePriority).not.toHaveBeenCalled();
  });

  it.each([
    [
      'waiting for its rate limit',
      new RateLimitedError(1_000, { rate: 1, until: Date.now() + 1_000 }),
    ],
    ['whose record was refused', new RecordFailedError(new Error('read-only'))],
    ['with an unreadable secret', new UnreadableSecretError('app_1', 'ep_1')],
  ])('keeps the level of a job %s', async (_case, error) => {
    const job = await putBack(error, 3);

    expect(job.changePriority).not.toHaveBeenCalled();
  });
});
