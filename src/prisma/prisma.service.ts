import {
  Inject,
  Injectable,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { EnvironmentVariables } from '../config/env.validation.js';
import { poolSize } from './pool-size.js';

/** Which process this is: it decides the default size of the connection pool. */
export const PROCESS_ROLE = 'PROCESS_ROLE';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnApplicationShutdown
{
  constructor(
    config: ConfigService<EnvironmentVariables, true>,
    @Inject(PROCESS_ROLE) role: 'api' | 'worker',
  ) {
    const url = config.get('DATABASE_URL', { infer: true });
    const max = poolSize({
      configured: config.get('DATABASE_POOL_SIZE', { infer: true }),
      role,
      workerConcurrency: config.get('WORKER_CONCURRENCY', { infer: true }),
    });
    // Prisma 7 talks to Postgres through the `pg` driver via an adapter. `max`
    // is the size of its connection pool: a query that finds every connection
    // busy waits in the process for one.
    super({ adapter: new PrismaPg({ connectionString: url, max }) });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  /**
   * The LAST shutdown phase, on purpose. BullMQ workers finish their in-flight
   * jobs during onModuleDestroy and the HTTP server drains its requests after
   * that; both still need the database until they're done.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }
}
