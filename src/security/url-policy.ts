import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isIP } from 'node:net';
import { EnvironmentVariables } from '../config/env.validation.js';
import { DNS_RESOLVER, type Resolver } from './dns-resolver.js';
import { isPrivateAddress } from './private-address.js';

export class BlockedUrlError extends Error {}

/**
 * The host didn't resolve, so we can't tell whether it is safe. Still refused
 * (a BlockedUrlError), but unlike a private address this is often temporary:
 * a delivery that hits it is retried, not dead-lettered.
 */
export class UnresolvableHostError extends BlockedUrlError {}

/**
 * SSRF guard. Anyone with an API key chooses where Hookrelay sends requests, so
 * without this they could point an endpoint at http://169.254.169.254/ (cloud
 * credentials) or an internal admin service and read the reply in the attempt log.
 *
 * Checked twice: when an endpoint is saved, and again right before each send,
 * because DNS can change after the endpoint was created.
 *
 * Known gap: fetch resolves the name again when connecting, so a DNS server
 * that answers differently the second time ("DNS rebinding") could still slip
 * through. Closing that needs pinning the connection to the checked IP.
 */
@Injectable()
export class UrlPolicy {
  readonly allowPrivate: boolean;

  constructor(
    config: ConfigService<EnvironmentVariables, true>,
    @Inject(DNS_RESOLVER) private readonly resolve: Resolver,
  ) {
    this.allowPrivate = config.get('ALLOW_PRIVATE_URLS', { infer: true });
  }

  /** Throws BlockedUrlError if any address the URL's host resolves to is private. */
  async assertAllowed(url: string): Promise<void> {
    if (this.allowPrivate) return;
    const host = new URL(url).hostname.replace(/^\[|\]$/g, ''); // [::1] -> ::1
    const addresses = isIP(host)
      ? [host]
      : await this.resolve(host, { all: true })
          .then((results) => results.map((r) => r.address))
          .catch(() => {
            throw new UnresolvableHostError(`Could not resolve host "${host}"`);
          });
    const bad = addresses.find(isPrivateAddress);
    if (bad) {
      throw new BlockedUrlError(
        `URL resolves to a private or reserved address (${bad})`,
      );
    }
  }
}
