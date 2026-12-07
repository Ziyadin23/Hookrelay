import { INestApplication } from '@nestjs/common';
import { Test, TestingModuleBuilder } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { once } from 'node:events';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/app.setup.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { REDIS } from '../../src/redis/redis.module.js';
import { TEST_ENV } from '../test-env.js';

export interface TestContext {
  app: INestApplication<App>;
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
  const app = moduleRef.createNestApplication<INestApplication<App>>();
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

/** Empties every table. Cascades from applications cover everything else. */
export async function resetDatabase(prisma: PrismaService): Promise<void> {
  await prisma.$executeRawUnsafe('TRUNCATE applications CASCADE');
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
