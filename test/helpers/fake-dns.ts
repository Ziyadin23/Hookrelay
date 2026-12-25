import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import type { Resolver } from '../../src/security/dns-resolver.js';

/**
 * A DNS server the test controls. It answers every host name from `answer`
 * (addresses, or an error to fail with), which a test can change at any time,
 * and remembers each name it was asked about. Nothing here touches the network.
 */
export class FakeDns {
  /** Host names asked about, in order: one entry per resolution. */
  readonly asked: string[] = [];

  constructor(public answer: string[] | Error = []) {}

  /** Hand this to whatever takes a Resolver. */
  readonly resolve: Resolver = async (hostname) => {
    this.asked.push(hostname);
    if (!Array.isArray(this.answer)) throw this.answer;
    return this.answer.map((address): LookupAddress => ({
      address,
      family: isIP(address),
    }));
  };

  reset(answer: string[] | Error = []): void {
    this.answer = answer;
    this.asked.length = 0;
  }
}

/** A resolver's failure for a name that doesn't exist (shaped like `dns.lookup`'s). */
export function dnsNotFound(hostname: string): Error {
  return Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
    code: 'ENOTFOUND',
    syscall: 'getaddrinfo',
    hostname,
  });
}
