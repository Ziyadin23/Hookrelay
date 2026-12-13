import type { ConfigService } from '@nestjs/config';
import type { TestingModuleBuilder } from '@nestjs/testing';
import type { EnvironmentVariables } from '../../src/config/env.validation.js';
import {
  DNS_RESOLVER,
  type Resolver,
  systemResolver,
} from '../../src/security/dns-resolver.js';
import { UrlPolicy } from '../../src/security/url-policy.js';

/** The production setting (ALLOW_PRIVATE_URLS=false), for tests that run with it on. */
export function strictUrlPolicy(
  resolver: Resolver = systemResolver,
): UrlPolicy {
  const config = { get: () => false } as unknown as ConfigService<
    EnvironmentVariables,
    true
  >;
  return new UrlPolicy(config, resolver);
}

/**
 * Runs the app or worker with the production setting AND the given DNS: the
 * strict policy, and `resolver` for everything that resolves a host name (the
 * save-time check and, in the worker, the connection itself).
 */
export function strictWithDns(
  builder: TestingModuleBuilder,
  resolver: Resolver = systemResolver,
): TestingModuleBuilder {
  return builder
    .overrideProvider(DNS_RESOLVER)
    .useValue(resolver)
    .overrideProvider(UrlPolicy)
    .useValue(strictUrlPolicy(resolver));
}
