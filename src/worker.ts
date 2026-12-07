import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  // On SIGTERM/SIGINT, Nest closes the BullMQ workers, which wait for
  // in-flight jobs to finish before the process exits.
  app.enableShutdownHooks();
  new Logger('Worker').log('Worker started');
}

await bootstrap();
