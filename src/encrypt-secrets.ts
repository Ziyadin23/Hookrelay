/**
 * `npm run secrets:encrypt` (ADR 0011): encrypts with the current key every
 * stored secret and bot token that is not yet. Run it once after upgrading from
 * a version without encryption, and again to finish a key rotation.
 *
 * It runs from the build (`npm run build` first; the Docker images have it) and
 * reads the same settings as the API and the worker, from the environment or
 * .env. It exits with 1 if any endpoint is left unconverted.
 */
import 'reflect-metadata';
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { validateEnv } from './config/env.validation.js';
import {
  describeReport,
  encryptStoredSecrets,
} from './crypto/encrypt-stored-secrets.js';
import { SecretCipher } from './crypto/secret-cipher.js';
import { PrismaClient } from './generated/prisma/client.js';

const env = validateEnv(process.env);
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
});
try {
  const cipher = new SecretCipher(
    env.SECRETS_ENCRYPTION_KEY,
    env.SECRETS_ENCRYPTION_KEY_PREVIOUS,
  );
  const report = await encryptStoredSecrets(prisma, cipher);
  for (const line of describeReport(report)) console.log(line);
  if (report.failed.length > 0) process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
