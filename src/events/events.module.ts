import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module.js';
import { EventsController } from './events.controller.js';
import { EventsService } from './events.service.js';

@Module({
  imports: [QueueModule.forRoot('producer')],
  controllers: [EventsController],
  providers: [EventsService],
})
export class EventsModule {}
