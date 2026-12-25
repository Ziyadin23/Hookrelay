import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module.js';
import { IngestRateLimiter } from '../rate-limit/ingest-rate-limiter.js';
import { EventsController } from './events.controller.js';
import { EventsService } from './events.service.js';

@Module({
  imports: [QueueModule.forRoot('producer')],
  controllers: [EventsController],
  providers: [EventsService, IngestRateLimiter],
  // For the route that sends a test event, in EndpointsModule. This module must
  // not import that one back: it reads endpoints through Prisma.
  exports: [EventsService, IngestRateLimiter],
})
export class EventsModule {}
