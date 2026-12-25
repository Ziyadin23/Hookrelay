import { Module } from '@nestjs/common';
import { StatsController } from './stats.controller.js';
import { STATS_STATEMENT_TIMEOUT_MS, StatsService } from './stats.service.js';

@Module({
  controllers: [StatsController],
  providers: [
    StatsService,
    { provide: STATS_STATEMENT_TIMEOUT_MS, useValue: 2_000 },
  ],
})
export class StatsModule {}
