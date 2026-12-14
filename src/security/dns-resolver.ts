import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { lookup } from 'node:dns/promises';

/**
 * Turns a host name into ALL of its addresses, exactly like
 * `dns.lookup(hostname, { all: true })`. Everything that resolves an endpoint's
 * host name goes through one of these (the save-time check and the guarded
 * connection), so a test can play the DNS server by providing its own.
 */
export type Resolver = (
  hostname: string,
  options: LookupAllOptions,
) => Promise<LookupAddress[]>;

/** The real one: the operating system's resolver, which is what `fetch` would use too. */
export const systemResolver: Resolver = lookup;

/** Injection token for the Resolver. */
export const DNS_RESOLVER = Symbol('DNS_RESOLVER');
