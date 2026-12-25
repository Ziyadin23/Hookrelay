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
        'Receivers verify the Standard Webhooks signature headers.\n\n' +
        'To send a first event: create an application (admin key), register an ' +
        'endpoint with its API key, then `POST /v1/events`. `GET /v1/events/{id}` ' +
        'shows how the delivery is going.',
    )
    .setVersion('0.1.0')
    // In the order somebody new needs them.
    .addTag(
      'applications',
      'Tenants, each with its own API key. Needs the admin key.',
    )
    .addTag('endpoints', 'Where events are delivered: URLs and Telegram chats.')
    .addTag(
      'events',
      'Send events, follow their delivery, replay and retry it.',
    )
    .addTag('stats', 'Is everything being delivered, and what needs attention?')
    .addTag('health', 'For load balancers and monitoring. No key.')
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
