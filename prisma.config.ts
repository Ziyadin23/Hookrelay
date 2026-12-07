import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // Not env('DATABASE_URL'): that throws when the variable is missing, which
  // would break `prisma generate` (run by npm install) in CI and Docker builds,
  // where no database exists. Migrate commands still fail clearly without it.
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
