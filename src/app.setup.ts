import { ValidationPipe } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { setupOpenApi } from './openapi.js';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaExceptionFilter } from './common/prisma-exception.filter.js';

/**
 * App-wide settings, shared by main.ts and the integration tests so tests run
 * against exactly the same pipeline as production.
 */
export function configureApp(app: NestExpressApplication): void {
  app.useLogger(app.get(Logger));
  // Events up to 256 KB. Express's default is 100 KB; larger bodies get a 413.
  app.useBodyParser('json', { limit: '256kb' });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip properties without decorators...
      forbidNonWhitelisted: true, // ...and reject requests that send them
      transform: true, // turn query strings into typed DTO instances
    }),
  );
  app.useGlobalFilters(
    new PrismaExceptionFilter(app.get(HttpAdapterHost).httpAdapter),
  );
  setupOpenApi(app);
  app.enableShutdownHooks();
}
