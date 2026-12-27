import { existsSync } from 'node:fs';
import { join } from 'node:path';

// A git worktree has its own test database, Redis db and Telegram port in
// .env.test (scripts/setup-worktree.ts). loadEnvFile leaves variables that are
// already set alone, so CI and `TEST_DATABASE_URL=... npm test` still win.
const envFile = join(import.meta.dirname, '.env.test');
const ownServices = existsSync(envFile);
if (ownServices) process.loadEnvFile(envFile);

// Jest runs in native ESM mode (NestJS 12 is ESM-only), hence
// `node --experimental-vm-modules` in the npm scripts.
const common = {
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  // Source files import './foo.js' (required by ESM); map that back to './foo.ts'.
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  transform: { '^.+\\.ts$': ['ts-jest', { useESM: true }] },
  // Decorators (Nest, class-validator) need this; main.ts gets it via @nestjs/core.
  setupFiles: ['reflect-metadata'],
};

/** @type {import('jest').Config} */
export default {
  // Global (Jest ignores it per project). Retry and rate-limit tests wait for
  // real, short delays; unit tests finish in milliseconds anyway.
  testTimeout: 20_000,
  projects: [
    {
      ...common,
      displayName: 'unit',
      testMatch: [
        '<rootDir>/src/**/*.spec.ts',
        '<rootDir>/scripts/**/*.spec.ts',
        '<rootDir>/loadtest/**/*.spec.ts',
      ],
    },
    {
      ...common,
      displayName: 'e2e',
      testMatch: ['<rootDir>/test/**/*.e2e-spec.ts'],
      setupFiles: [...common.setupFiles, '<rootDir>/test/setup-env.ts'],
      globalSetup: '<rootDir>/test/global-setup.ts',
      // Leaves a worktree's own Redis db empty, so it can be handed out again.
      ...(ownServices && {
        globalTeardown: '<rootDir>/test/global-teardown.ts',
      }),
    },
  ],
};
