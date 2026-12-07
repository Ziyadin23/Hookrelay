import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule, TestingModuleBuilder } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { once } from 'node:events';
import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/app.setup.js';
import { DeliveryProcessor } from '../../src/delivery/delivery.processor.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { DELIVERY_QUEUE } from '../../src/queue/queue.constants.js';
import { REDIS } from '../../src/redis/redis.module.js';
import { TEST_ENV } from '../test-env.js';

export interface TestContext {
  app: NestExpressApplication;
  prisma: PrismaService;
  http: () => ReturnType<typeof request>;
}

/**
 * Boots the real AppModule with the same pipes/filters as production.
 * `customize` can override providers, e.g. to simulate a dependency being down.
 */
export async function createTestApp(
  customize: (builder: TestingModuleBuilder) => TestingModuleBuilder = (b) => b,
): Promise<TestContext> {
  const moduleRef = await customize(
    Test.createTestingModule({ imports: [AppModule] }),
  ).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  configureApp(app);
  await app.init();
  await redisSettled(app.get<Redis>(REDIS));
  return {
    app,
    prisma: app.get(PrismaService),
    http: () => request(app.getHttpServer()),
  };
}

/**
 * Waits for the Redis client to finish connecting. A real server shuts down long
 * after connecting; a test that closes the app mid-connect leaves ioredis timers
 * running for ~2s, and Jest reports them as open handles.
 */
async function redisSettled(redis: Redis): Promise<void> {
  if (redis.status === 'connecting' || redis.status === 'connect') {
    await Promise.race([once(redis, 'ready'), once(redis, 'end')]);
  }
}

/**
 * Empties every table (cascading from applications). With a worker running,
 * first let its in-flight jobs finish and drop queued ones (e.g. a pending
 * retry from the previous test); otherwise a job could still be writing while
 * TRUNCATE runs, and the two deadlock.
 */
export async function resetDatabase(
  prisma: PrismaService,
  worker?: TestingModule,
): Promise<void> {
  if (!worker) {
    await prisma.$executeRawUnsafe('TRUNCATE applications CASCADE');
    return;
  }
  const consumer = worker.get(DeliveryProcessor).worker;
  await consumer.pause(); // resolves once active jobs are done
  try {
    await worker.get<Queue>(getQueueToken(DELIVERY_QUEUE)).drain(true);
    await prisma.$executeRawUnsafe('TRUNCATE applications CASCADE');
  } finally {
    await consumer.resume();
  }
}

export const adminAuth = { Authorization: `Bearer ${TEST_ENV.ADMIN_API_KEY}` };

export function appAuth(apiKey: string) {
  return { Authorization: `Bearer ${apiKey}` };
}

/** Creates an application through the API and returns it with its plaintext key. */
export async function createApplication(
  ctx: TestContext,
  name = 'Test app',
): Promise<{ id: string; apiKey: string }> {
  const res = await ctx
    .http()
    .post('/v1/applications')
    .set(adminAuth)
    .send({ name })
    .expect(201);
  return { id: res.body.id, apiKey: res.body.apiKey };
}
