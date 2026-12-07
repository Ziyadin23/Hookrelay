import {
  Injectable,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { EnvironmentVariables } from '../config/env.validation.js';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnApplicationShutdown
{
  constructor(config: ConfigService<EnvironmentVariables, true>) {
    const url = config.get('DATABASE_URL', { infer: true });
    // Prisma 7 talks to Postgres through the `pg` driver via an adapter.
    super({ adapter: new PrismaPg({ connectionString: url }) });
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
