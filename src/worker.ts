import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { WorkerModule } from './worker.module.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  // On SIGTERM/SIGINT, Nest closes the BullMQ workers, which wait for
  // in-flight jobs to finish before the process exits.
  app.enableShutdownHooks();
  app.get(Logger).log('Worker started', 'Worker');
}

await bootstrap();
