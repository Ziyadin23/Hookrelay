import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { Resolver as CaresResolver } from 'node:dns/promises';

/**
 * Turns a host name into ALL of its addresses, called like
 * `dns.lookup(hostname, { all: true })`. Everything that resolves an endpoint's
 * host name under the SSRF guard goes through one of these (the save-time check
 * and the guarded connection), so a test can play the DNS server by providing
 * its own.
 */
export type Resolver = (
  hostname: string,
  options: LookupAllOptions,
) => Promise<LookupAddress[]>;

/** Injection token for the Resolver. */
export const DNS_RESOLVER = Symbol('DNS_RESOLVER');

/**
 * How long c-ares waits for a name server before it asks again, or asks the next
 * one. A reply that comes after it has asked again is dropped, so this has to
 * cover a slow answer and not only a normal one.
 */
const QUERY_TIMEOUT_MS = 2000;
const QUERY_TRIES = 2;

/**
 * The longest a lookup may take. The two settings above don't bound it: they are
 * per name server, the wait grows on each try, and with three servers they add
 * up to 18 s. This is half the default DELIVERY_TIMEOUT_MS, so a name that
 * can't be resolved is recorded as that, not as a receiver that timed out.
 */
const LOOKUP_DEADLINE_MS = 5000;

/** Names that mean this machine (RFC 6761). */
const LOCALHOST = /(^|\.)localhost\.?$/i;
const LOOPBACK: LookupAddress[] = [
  { address: '127.0.0.1', family: 4 },
  { address: '::1', family: 6 },
];

/** c-ares codes that would mislead in a delivery's log, and what to say instead. */
const RECORDED_AS: Record<string, string> = {
  // Our own deadline ended the lookup.
  ECANCELLED: 'ETIMEOUT',
  // OUR name server's port is closed. In a delivery's log it would read as the
  // receiver refusing the connection.
  ECONNREFUSED: 'ESERVFAIL',
};

/**
 * Resolves with c-ares (`dns.Resolver`), not with `dns.lookup` (#125).
 *
 * `dns.lookup` runs getaddrinfo on libuv's thread pool, and only 2 of the pool's
 * 4 threads take lookups at a time. A name server that never answers holds one
 * for 10 s, so two such sends made every other lookup in the process wait, other
 * applications' included. c-ares uses a socket on the event loop: a silent name
 * server costs a pending promise.
 *
 * c-ares asks the name servers in /etc/resolv.conf about the name as written: no
 * /etc/hosts, no mDNS, no search list. With the SSRF guard on that costs little,
 * since names known only there are private: they are refused as unresolvable
 * instead of as private. `localhost` is answered here.
 *
 * `servers` and `deadlineMs` are parameters only so a test can bring its own
 * name server and not wait long.
 */
export function createDnsResolver({
  servers,
  deadlineMs = LOOKUP_DEADLINE_MS,
}: { servers?: string[]; deadlineMs?: number } = {}): Resolver {
  return async (hostname, { family }) => {
    const wanted = wantedFamilies(family);
    if (LOCALHOST.test(hostname)) {
      return LOOPBACK.filter((loopback) =>
        wanted.some((f) => f === loopback.family),
      );
    }

    // One per lookup: it reads resolv.conf as it is now, and cancel() ends this
    // lookup's questions and nobody else's. Making one takes about 40 µs.
    const dns = new CaresResolver({
      timeout: QUERY_TIMEOUT_MS,
      tries: QUERY_TRIES,
    });
    if (servers) dns.setServers(servers);
    const deadline = setTimeout(() => dns.cancel(), deadlineMs);
    try {
      // A and AAAA together, and either one is enough: the connection only goes
      // to addresses that were returned and checked, so an answer that is
      // missing can't bring a private address past the guard.
      const answers = await Promise.allSettled(
        wanted.map((f) => query(dns, hostname, f)),
      );
      const addresses = answers.flatMap((a) =>
        a.status === 'fulfilled' ? a.value : [],
      );
      if (addresses.length > 0) return addresses;
      throw couldNotResolve(
        hostname,
        answers.flatMap((a) => (a.status === 'rejected' ? [a.reason] : [])),
      );
    } finally {
      clearTimeout(deadline);
    }
  };
}

/**
 * IPv4 comes first. Most containers have no IPv6: an IPv6 address fails at once
 * there, and if it were tried first, its error would be the one recorded instead
 * of what went wrong over IPv4.
 */
function wantedFamilies(family: LookupAllOptions['family']): (4 | 6)[] {
  if (family === 4 || family === 'IPv4') return [4];
  if (family === 6 || family === 'IPv6') return [6];
  return [4, 6];
}

async function query(
  dns: CaresResolver,
  hostname: string,
  family: 4 | 6,
): Promise<LookupAddress[]> {
  const addresses =
    family === 4 ? await dns.resolve4(hostname) : await dns.resolve6(hostname);
  return addresses.map((address) => ({ address, family }));
}

/** The error of a name with no address, carrying c-ares' code (ENOTFOUND, ...). */
function couldNotResolve(
  hostname: string,
  errors: NodeJS.ErrnoException[],
): NodeJS.ErrnoException {
  // "No records of this type" says the least: any other reason is more telling.
  const cause = errors.find((e) => e.code !== 'ENODATA') ?? errors[0];
  const code = cause?.code ?? 'ENODATA';
  return Object.assign(
    new Error(`Could not resolve host "${hostname}"`, { cause }),
    { code: RECORDED_AS[code] ?? code },
  );
}
