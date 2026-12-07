import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

/**
 * Interactive API docs at /docs, raw spec at /docs-json.
 * DTO schemas come from the @nestjs/swagger CLI plugin (nest-cli.json), which
 * reads the TypeScript types and JSDoc comments at build time.
 */
export function setupOpenApi(app: INestApplication): void {
  const config = new DocumentBuilder()
    .setTitle('Hookrelay')
    .setDescription(
      'Webhook delivery service: send events, Hookrelay signs and delivers them ' +
        'to subscribed endpoints with retries (at-least-once). ' +
        'Receivers verify the Standard Webhooks signature headers.',
    )
    .setVersion('0.1.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        description: 'Application API key (hr_...)',
      },
      'app',
    )
    .addBearerAuth(
      { type: 'http', scheme: 'bearer', description: 'ADMIN_API_KEY' },
      'admin',
    )
    .build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('docs', app, document, { jsonDocumentUrl: 'docs-json' });
}
