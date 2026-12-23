import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isIP } from 'node:net';
import { EnvironmentVariables, NodeEnv } from '../config/env.validation.js';
import { DNS_RESOLVER, type Resolver } from './dns-resolver.js';
import { BLOCKED_ADDRESS_MESSAGE } from './guarded-lookup.js';
import { isPrivateAddress } from './private-address.js';
import { unsendableUrlReason } from './url-syntax.js';

export class BlockedUrlError extends Error {
  /**
   * The private address behind the refusal, if there was one. For the
   * server's log only: the message is what the API caller sees.
   */
  constructor(
    message: string,
    readonly address?: string,
  ) {
    super(message);
  }
}

/** The URL cannot be parsed, or uses a port fetch refuses: see unsendableUrlReason. */
export class InvalidUrlError extends BlockedUrlError {}

/**
 * The host didn't resolve, so the save-time check can't tell whether it is
 * safe and refuses it (a BlockedUrlError). Only that check throws this. At send
 * time a DNS failure is an ordinary network error: the delivery is retried.
 */
export class UnresolvableHostError extends BlockedUrlError {}

/**
 * SSRF guard. Anyone with an API key chooses where Hookrelay sends requests, so
 * without this they could point an endpoint at http://169.254.169.254/ (cloud
 * credentials) or an internal admin service and read the reply in the attempt log.
 *
 * Two layers, and only the second one is a guarantee:
 *
 * 1. When an endpoint is saved (`assertAllowed`): an early, friendly 400 for the
 *    API user. It resolves the host name and refuses private addresses, but it
 *    can only be advice. DNS can change after the endpoint is saved, and a
 *    hostile DNS server can answer this lookup one way and the next one
 *    another ("DNS rebinding").
 * 2. When a delivery connects: the worker sends through an HTTP agent whose
 *    sockets resolve the host name themselves, through `createGuardedLookup`.
 *    It refuses private addresses and connects to exactly the addresses it
 *    checked. The name is resolved once, inside the connection, so there is no
 *    second lookup for a DNS server to answer differently: what was checked is
 *    what is used. An IP-literal URL has nothing to resolve, so it never
 *    reaches that lookup; the worker judges it up front with
 *    `assertIpLiteralAllowed`.
 *
 * ALLOW_PRIVATE_URLS=true (local development) turns both layers off. Production
 * may use it too (a self-hosted install can deliver to internal services on
 * purpose), but every process then warns about it at startup.
 */
@Injectable()
export class UrlPolicy implements OnApplicationBootstrap {
  private readonly logger = new Logger(UrlPolicy.name);
  readonly allowPrivate: boolean;
  private readonly production: boolean;

  constructor(
    config: ConfigService<EnvironmentVariables, true>,
    @Inject(DNS_RESOLVER) private readonly resolve: Resolver,
  ) {
    this.allowPrivate = config.get('ALLOW_PRIVATE_URLS', { infer: true });
    this.production =
      config.get('NODE_ENV', { infer: true }) === NodeEnv.Production;
  }

  /**
   * Runs once when a process starts. The API and the worker both import
   * SecurityModule, so both say it. `.env.example` sets ALLOW_PRIVATE_URLS=true
   * and the Docker images run with NODE_ENV=production, so a copied `.env` is
   * easy to ship by accident: the warning is what makes it visible.
   */
  onApplicationBootstrap(): void {
    if (this.allowPrivate && this.production) {
      this.logger.warn(
        { setting: 'ALLOW_PRIVATE_URLS' },
        'SSRF protection is OFF: ALLOW_PRIVATE_URLS=true in production lets API users point endpoints at private and internal addresses (cloud metadata, internal services). Set it to false unless delivering to internal services is intended.',
      );
    }
  }

  /**
   * The save-time check. Throws InvalidUrlError if the URL cannot be sent to
   * at all, BlockedUrlError if any address the URL's host resolves to is
   * private, and UnresolvableHostError if it doesn't resolve. The first one is
   * checked under ALLOW_PRIVATE_URLS=true too: a URL that cannot be parsed is
   * not a private address, it is a URL nothing can send to.
   */
  async assertAllowed(url: string): Promise<void> {
    const problem = unsendableUrlReason(url);
    if (problem) throw new InvalidUrlError(problem);
    if (this.allowPrivate) return;
    const host = hostnameOf(url);
    const addresses = isIP(host) ? [host] : await this.resolveAll(host);
    assertPublic(addresses);
  }

  /**
   * The part of the send-time check the guarded connection cannot do: an IP
   * literal is never looked up, so it is judged as written, without DNS. Host
   * names pass; the connection checks those when it resolves them. A URL that
   * cannot be parsed has no host to judge: the sender refuses it itself
   * (unsendableUrlReason), without a request.
   */
  assertIpLiteralAllowed(url: string): void {
    if (this.allowPrivate || unsendableUrlReason(url) !== null) return;
    const host = hostnameOf(url);
    if (isIP(host)) assertPublic([host]);
  }

  private async resolveAll(host: string): Promise<string[]> {
    try {
      const results = await this.resolve(host, { all: true });
      return results.map((result) => result.address);
    } catch {
      throw new UnresolvableHostError(`Could not resolve host "${host}"`);
    }
  }
}

function hostnameOf(url: string): string {
  return new URL(url).hostname.replace(/^\[|\]$/g, ''); // [::1] -> ::1
}

function assertPublic(addresses: string[]): void {
  const bad = addresses.find(isPrivateAddress);
  if (bad) throw new BlockedUrlError(BLOCKED_ADDRESS_MESSAGE, bad);
}
