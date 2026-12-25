/**
 * Writes the API's OpenAPI document to docs/openapi.json (`npm run openapi`).
 * With `--check` it writes nothing, and fails if the file is out of date.
 *
 * It runs from the built code: the schemas come from the TypeScript types and
 * comments, which the Swagger plugin reads during `nest build`.
 */
import { readFile, writeFile } from 'node:fs/promises';

const FILE = new URL('../docs/openapi.json', import.meta.url);

// The app checks its settings as soon as its modules are imported, so they are
// set before that. Nothing uses them here: these are placeholders.
Object.assign(process.env, {
  DATABASE_URL: 'postgresql://unused',
  REDIS_URL: 'redis://unused',
  ADMIN_API_KEY: 'placeholder-to-write-the-openapi-file',
  SECRETS_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
});
const { NestFactory } = await import('@nestjs/core');
const { AppModule } = await import('./app.module.js');
const { openApiDocument } = await import('./openapi.js');

// Preview mode builds the application without creating any provider, so
// nothing connects to a database or to Redis.
const app = await NestFactory.create(AppModule, {
  preview: true,
  logger: false,
  abortOnError: false, // throw what went wrong, don't just exit
});
const document = `${JSON.stringify(openApiDocument(app), null, 2)}\n`;
await app.close();

if (!process.argv.includes('--check')) {
  await writeFile(FILE, document);
} else if ((await readFile(FILE, 'utf8').catch(() => '')) !== document) {
  console.error(
    'docs/openapi.json is out of date: run `npm run openapi` and commit the result.',
  );
  process.exitCode = 1;
}
