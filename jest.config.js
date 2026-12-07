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
      testMatch: ['<rootDir>/src/**/*.spec.ts'],
    },
    {
      ...common,
      displayName: 'e2e',
      testMatch: ['<rootDir>/test/**/*.e2e-spec.ts'],
      setupFiles: [...common.setupFiles, '<rootDir>/test/setup-env.ts'],
      globalSetup: '<rootDir>/test/global-setup.ts',
    },
  ],
};
