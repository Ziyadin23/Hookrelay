import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EnvironmentVariables } from '../config/env.validation.js';
import { DeliveryStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Events deleted per statement. Small enough that no single DELETE holds its
 * locks for long (each event takes its deliveries and attempts with it).
 */
export const RETENTION_BATCH_SIZE = 1000;

/**
 * Deletes events older than EVENT_RETENTION_DAYS; without it `events`,
 * `deliveries` and `delivery_attempts` grow forever. Foreign keys cascade, so
 * deleting an event also deletes its deliveries and their attempts.
 *
 * An event that still has a PENDING delivery is kept however old it is (e.g.
 * it was just replayed): deleting it would silently cancel that delivery.
 * It becomes deletable on a later run, once the delivery has finished.
 */
@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvironmentVariables, true>,
  ) {}

  /** Returns how many events were deleted. `batchSize` is a parameter for tests. */
  async purge(
    now: Date = new Date(),
    batchSize: number = RETENTION_BATCH_SIZE,
  ): Promise<number> {
    const days = this.config.get('EVENT_RETENTION_DAYS', { infer: true });
    const cutoff = new Date(now.getTime() - days * DAY_MS);
    const noPendingDelivery = {
      deliveries: { none: { status: DeliveryStatus.PENDING } },
    };

    let deleted = 0;
    for (;;) {
      // Oldest first, so a run that is interrupted has still made progress.
      const batch = await this.prisma.event.findMany({
        where: { createdAt: { lt: cutoff }, ...noPendingDelivery },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: batchSize,
      });
      if (batch.length === 0) break;

      // The guard is repeated: a replay may have added a PENDING delivery since the select.
      const { count } = await this.prisma.event.deleteMany({
        where: { id: { in: batch.map((e) => e.id) }, ...noPendingDelivery },
      });
      deleted += count;
      if (batch.length < batchSize) break;
    }

    if (deleted > 0) {
      this.logger.log(
        { deleted, retentionDays: days },
        'deleted events past retention',
      );
    }
    return deleted;
  }
}
