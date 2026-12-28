import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module.js';
import {
  DEFAULT_INGEST_LIMITER_DEADLINE_MS,
  INGEST_LIMITER_DEADLINE_MS,
  IngestRateLimiter,
} from '../rate-limit/ingest-rate-limiter.js';
import { EventsController } from './events.controller.js';
import { EventsService } from './events.service.js';
import { ReplayMissedService } from './replay-missed.service.js';

@Module({
  imports: [QueueModule.forRoot('producer')],
  controllers: [EventsController],
  providers: [
    EventsService,
    ReplayMissedService,
    IngestRateLimiter,
    {
      provide: INGEST_LIMITER_DEADLINE_MS,
      useValue: DEFAULT_INGEST_LIMITER_DEADLINE_MS,
    },
  ],
  // For the routes in EndpointsModule that send a test event and replay what an
  // endpoint missed. This module must not import that one back: it reads
  // endpoints through Prisma.
  exports: [EventsService, ReplayMissedService, IngestRateLimiter],
})
export class EventsModule {}
