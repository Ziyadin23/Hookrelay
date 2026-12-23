import type { LookupAddress, LookupOptions } from 'node:dns';
import type { LookupFunction } from 'node:net';
import type { Resolver } from './dns-resolver.js';
import { isPrivateAddress } from './private-address.js';

/**
 * Marks the error of a connection the guard refused. `fetch` wraps the errors
 * of the socket under it (`TypeError: fetch failed`, with the real error as its
 * `cause`), and the delivery code has to tell "refused: private address" from
 * "the network failed" without reading messages (#14). A property survives
 * wrapping, rewording and Jest's separate copy of every class; text does not.
 */
export const BLOCKED_ADDRESS_CODE = 'HOOKRELAY_BLOCKED_ADDRESS';

/**
 * The wording of a refused address, shared by the save-time check and the
 * connection. It never contains the address: it reaches the API caller and the
 * stored attempt, and the tenant chooses the host name while the operator's DNS
 * answers it, so telling them the answer would map the operator's internal
 * names to addresses. The address is kept on the error, for the server's log.
 */
export const BLOCKED_ADDRESS_MESSAGE =
  'URL resolves to a private or reserved address';

/** The guarded lookup refused the connection: the host resolves to a private or reserved address. */
export class BlockedAddressError extends Error {
  readonly code = BLOCKED_ADDRESS_CODE;

  constructor(readonly address: string) {
    super(BLOCKED_ADDRESS_MESSAGE);
    this.name = 'BlockedAddressError';
  }
}

/**
 * The block inside `error` or its `cause` chain, found by its code alone (never
 * by class or message). `undefined` for every other error, DNS failures included.
 */
export function findBlockedAddressError(
  error: unknown,
): { message: string; address?: string } | undefined {
  let current = error;
  for (let depth = 0; depth < 5; depth++) {
    if (typeof current !== 'object' || current === null) return undefined;
    if ((current as { code?: unknown }).code === BLOCKED_ADDRESS_CODE) {
      return current as { message: string; address?: string };
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * A `lookup` for `net.connect` (and so for an undici Agent's `connect.lookup`)
 * that resolves the host name itself and refuses private addresses.
 *
 * This is the whole defence against DNS rebinding: a socket asked to connect to
 * a name calls this instead of resolving the name on its own, and connects to
 * exactly the addresses it hands back. The name is resolved once, here, so the
 * answer that was checked is the answer that is used: there is no second
 * lookup for a DNS server to answer differently.
 *
 * - The resolver is always asked for ALL addresses, and the connection is
 *   refused if ANY of them is private. Not just the one the caller would pick:
 *   a name that points at both a public and a private address is not ours to
 *   gamble on.
 * - It then answers in the shape the caller asked for: every address for
 *   `options.all` (what `autoSelectFamily` uses to try them in turn), else the
 *   first one.
 * - A name that doesn't resolve is a plain DNS error that keeps the resolver's
 *   code (ENOTFOUND, EAI_AGAIN, ...). Only a refused address carries
 *   BLOCKED_ADDRESS_CODE, so only that is permanent.
 *
 * `isBlocked` is a parameter only so a test can point the whole chain at a
 * local server.
 */
export function createGuardedLookup(
  resolve: Resolver,
  isBlocked: (address: string) => boolean = isPrivateAddress,
): LookupFunction {
  return (hostname, options, callback) => {
    void checkedAddresses(resolve, isBlocked, hostname, options).then(
      (addresses) => {
        if (options.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      },
      (error: NodeJS.ErrnoException) => {
        // Like dns.lookup, report an error with nothing but the error.
        (callback as (error: NodeJS.ErrnoException) => void)(error);
      },
    );
  };
}

async function checkedAddresses(
  resolve: Resolver,
  isBlocked: (address: string) => boolean,
  hostname: string,
  options: LookupOptions,
): Promise<LookupAddress[]> {
  let addresses: LookupAddress[];
  try {
    addresses = await resolve(hostname, { ...options, all: true });
  } catch (cause) {
    throw couldNotResolve(hostname, errorCode(cause), cause);
  }
  if (addresses.length === 0) throw couldNotResolve(hostname, 'ENOTFOUND');

  const blocked = addresses.find(({ address }) => isBlocked(address));
  if (blocked) throw new BlockedAddressError(blocked.address);
  return addresses;
}

function couldNotResolve(
  hostname: string,
  code: string | undefined,
  cause?: unknown,
): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(
    `Could not resolve host "${hostname}"`,
    { cause },
  );
  if (code) error.code = code;
  return error;
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}
