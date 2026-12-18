import { validateEnv } from '../../src/config/env.validation.js';

/**
 * @nestjs/config reads the environment once, at import, so changing process.env
 * in a test would do nothing. Instead, serve the test environment's settings
 * with some of them overridden:
 *
 *   createTestWorker((b) =>
 *     b.overrideProvider(ConfigService).useValue(configWith({ ... })),
 *   );
 */
export function configWith(overrides: Record<string, string>) {
  const env = validateEnv({ ...process.env, ...overrides });
  return { get: (key: keyof typeof env) => env[key] };
}
