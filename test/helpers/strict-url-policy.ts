import type { ConfigService } from '@nestjs/config';
import type { EnvironmentVariables } from '../../src/config/env.validation.js';
import { UrlPolicy } from '../../src/security/url-policy.js';

/** The production setting (ALLOW_PRIVATE_URLS=false), for tests that run with it on. */
export function strictUrlPolicy(): UrlPolicy {
  const config = { get: () => false } as unknown as ConfigService<
    EnvironmentVariables,
    true
  >;
  return new UrlPolicy(config);
}
