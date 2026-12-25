import {
  Controller,
  Get,
  HttpCode,
  Inject,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import { Redis } from 'ioredis';
import { PrismaService } from '../prisma/prisma.service.js';
import { REDIS } from '../redis/redis.module.js';
import {
  LivenessResponse,
  NotReadyResponse,
  ReadinessResponse,
} from './health.response.js';

type CheckStatus = 'up' | 'down';

const CHECK_TIMEOUT_MS = 2000;

/** Rejects if `promise` takes longer than `ms`, so a hung dependency can't hang the probe. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer); // don't leave a pending timer behind on success
  }
}

async function check(fn: () => Promise<unknown>): Promise<CheckStatus> {
  try {
    await withTimeout(fn(), CHECK_TIMEOUT_MS);
    return 'up';
  } catch {
    return 'down';
  }
}

@ApiTags('health')
@Controller('health')
export class HealthController implements OnModuleDestroy {
  private shuttingDown = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /** Liveness: the process is running. Restart it if this fails. */
  @Get()
  @HttpCode(200)
  live(): LivenessResponse {
    return { status: 'ok' };
  }

  /** First shutdown phase: tell the load balancer to stop sending us traffic. */
  onModuleDestroy(): void {
    this.shuttingDown = true;
  }

  /**
   * Readiness: should the load balancer send traffic here?
   *
   * @remarks Only Postgres decides that: the API accepts events without Redis
   * (ADR 0001, the reconciler enqueues them later). Failing on Redis would pull
   * every instance out at once. A Redis outage is reported as `degraded` with a
   * 200 instead.
   */
  @Get('ready')
  @ApiServiceUnavailableResponse({
    description: 'The database is unreachable, or the process is shutting down',
    type: NotReadyResponse,
  })
  async ready(): Promise<ReadinessResponse> {
    if (this.shuttingDown) {
      throw new ServiceUnavailableException({ status: 'shutting_down' });
    }
    const [database, redis] = await Promise.all([
      check(() => this.prisma.$queryRaw`SELECT 1`),
      check(() => this.redis.ping()),
    ]);
    const checks = { database, redis };
    if (database === 'down') {
      throw new ServiceUnavailableException({ status: 'error', checks });
    }
    return { status: redis === 'down' ? 'degraded' : 'ok', checks };
  }
}
