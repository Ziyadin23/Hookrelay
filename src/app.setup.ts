import { INestApplication, ValidationPipe } from '@nestjs/common';

/**
 * App-wide settings, shared by main.ts and the integration tests so tests run
 * against exactly the same pipeline as production.
 */
export function configureApp(app: INestApplication): void {
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip properties without decorators...
      forbidNonWhitelisted: true, // ...and reject requests that send them
      transform: true, // turn query strings into typed DTO instances
    }),
  );
  app.enableShutdownHooks();
}
