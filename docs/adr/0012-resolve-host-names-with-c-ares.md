# 0012: Resolve customers' host names with c-ares, not getaddrinfo

**Status:** accepted

## Context
Node's usual way to look up a name, `dns.lookup`, runs the system's
`getaddrinfo` on libuv's thread pool. The pool has 4 threads for the whole
process, and libuv lets lookups use only half of them: **2 lookups run at a
time**, the rest queue. A name server that never answers holds one for 10 s
(Linux's default: 5 s, tried twice).

Anyone with an API key chooses the host name. So two sends to a silent name
stalled every other lookup in the worker, other applications' included, and a
healthy receiver's deliveries failed with a timeout (#125).

## Decision
With the SSRF guard on, the save-time check and the worker's connections resolve
with c-ares (`dns.Resolver`, part of Node). It sends the DNS questions itself,
on sockets in the event loop, so a silent name server costs a pending promise
and not a thread.

- A and AAAA are asked together. If one of them fails or is silent, the other
  one's addresses are used: a connection only goes to addresses that were
  returned and checked, so a missing answer can't let a private address in.
- **A lookup gives up after 5 s**, half the default `DELIVERY_TIMEOUT_MS`, by
  cancelling its questions (each lookup has its own `Resolver`, so it cancels
  nobody else's). c-ares' `timeout` and `tries` don't bound a lookup: they are
  per name server and the wait grows with each try. Measured on Node 22 and 26,
  `timeout: 2000, tries: 2` gave up after 7 s with one silent server and 18 s
  with three. We keep those two values, so that within the 5 s a lost packet is
  asked again and a second server gets its turn.
- `localhost` and `*.localhost` are answered in our code, with loopback
  addresses, which the guard refuses.
- A DNS failure is still an ordinary network error and is retried. The attempt
  records `ENOTFOUND`, `ENODATA`, `ESERVFAIL`, `ETIMEOUT`, ... and "Could not
  resolve host".
- `ALLOW_PRIVATE_URLS=true` keeps the system resolver.

## Why not more threads
`UV_THREADPOOL_SIZE` only moves the limit: with N threads, about N/2 lookups run
at a time. A lookup can't be cancelled, so it outlives the attempt that gave up
on it, and how many pile up depends on how many endpoints point at silent names
and on how long the system resolver waits. A socket has no such limit to choose.

## What c-ares gives up
It asks the name servers of `/etc/resolv.conf` about the name as written:

- No `/etc/hosts`, mDNS (`.local`) or search list. A name that only resolves
  through them (a Kubernetes short service name, say) is refused as "Could not
  resolve host" instead of as a private address; nothing is sent either way. A
  public address pinned in `/etc/hosts` is ignored.
- The `timeout` and `attempts` options of `resolv.conf` are replaced by ours.
- When a name server answers `SERVFAIL`, the next one is not asked
  (`getaddrinfo` would ask it).
- IPv6 addresses are returned even on a host without IPv6. IPv4 ones come first,
  and there an IPv6 attempt fails at once.

## Consequences
- With `ALLOW_PRIVATE_URLS=true` the stall is still possible. That setting is
  for local development, which needs `localhost` and names from `/etc/hosts`,
  and for installs that trust whoever creates their endpoints.
- A name server that answers one address family and drops the other costs 5 s on
  each new connection (`getaddrinfo` took 15 s in the same test). Connections
  are reused, so a busy endpoint doesn't pay it on every delivery.
- Telegram, Postgres and Redis are still looked up by the system resolver: the
  operator chose those names.

## Alternatives
- **A time limit around `dns.lookup`:** frees the attempt, but not the thread.
- **Caching answers:** does nothing for a name that never answers, and would
  serve stale ones.
