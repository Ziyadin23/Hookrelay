import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';

/**
 * The API's OpenAPI document. Its schemas come from the @nestjs/swagger CLI
 * plugin (nest-cli.json), which reads the TypeScript types and JSDoc comments
 * at build time. A copy is committed as docs/openapi.json (see write-openapi.ts).
 */
export function openApiDocument(app: INestApplication): OpenAPIObject {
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
  return SwaggerModule.createDocument(app, config);
}

/** Interactive API docs at /docs, the document itself at /docs-json. */
export function setupOpenApi(app: INestApplication): void {
  SwaggerModule.setup('docs', app, openApiDocument(app), {
    jsonDocumentUrl: 'docs-json',
  });
}
