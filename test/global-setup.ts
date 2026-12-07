import { execSync } from 'node:child_process';

/**
 * Runs once before the integration suite: bring the test DB schema up to date.
 * Self-contained on purpose: Jest loads this file outside its module mapper,
 * so it can't import ./test-env.ts. Keep the default in sync with that file.
 */
export default function globalSetup(): void {
  const url =
    process.env.TEST_DATABASE_URL ??
    'postgresql://hookrelay:hookrelay@localhost:5432/hookrelay_test';
  execSync('npx prisma migrate deploy', {
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
}
