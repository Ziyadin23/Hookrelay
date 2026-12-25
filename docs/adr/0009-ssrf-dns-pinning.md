# 0009: Connect to the address the SSRF guard checked (DNS pinning)

**Status:** accepted

## Context
Anyone with an API key chooses where Hookrelay sends requests. Without a guard
they could point an endpoint at `http://169.254.169.254/` (cloud credentials) or
an internal service, and read the answer in the attempt log, where we keep the
first 1 KB of every response.

The guard resolved the endpoint's host name just before each send. Then `fetch`
resolved the name **again** to connect. That is a time-of-check to time-of-use
gap (TOCTOU): a DNS server that answers with a public address the first time and
`127.0.0.1` or `169.254.169.254` the second time (**DNS rebinding**) got the
signed webhook, and its reply landed in the attempt log (#37).

## Decision
The connection is the only thing that resolves the name, and the answer it
checks is the answer it uses. This is **DNS pinning**: the name is pinned to the
addresses that were checked.

- The worker sends through an undici `Agent` whose `connect.lookup` is
  `createGuardedLookup()`. When a socket opens, that function resolves the name
  itself, asks for **all** the addresses, refuses the connection if **any** of
  them is private, and otherwise hands the socket exactly those addresses. There
  is no second lookup for a DNS server to answer differently.
- The names are resolved with c-ares, not with `dns.lookup`, so that a name
  server that never answers can't stall other lookups: see
  [ADR 0012](0012-resolve-host-names-with-c-ares.md).
- An IP-literal URL never reaches a lookup, so `UrlPolicy.assertIpLiteralAllowed`
  judges it, without DNS, just before sending.
- The check when an endpoint is saved stays, as an early, friendly 400. It is
  advice only: DNS can change after the save.
- A refused address is `blocked`: nothing is sent and the attempt is recorded as
  a PERMANENT failure ("Blocked: ..."). A name that doesn't resolve is an
  ordinary network error and is retried. `blocked` is decided from an error
  `code` found in the error's `cause` chain, never from the message text (#14).
- `ALLOW_PRIVATE_URLS=true` (local development) uses a plain `Agent` and skips
  the IP-literal check, so both layers are off. With `NODE_ENV=production` the
  API and the worker log a warning at startup when it is on.

## Consequences
- A new dependency, `undici`. Node's built-in `fetch` doesn't let a caller
  control how a connection resolves a name, but undici's own `fetch` and `Agent`
  do. undici 8 needs Node 22.19 or newer, so `engines` in `package.json` says so
  too.
- We send HTTP/1.1 only (`allowH2: false`), as the built-in `fetch` did. The
  error texts we record didn't change.
- Every new connection is checked when it opens. A connection kept open for reuse
  was checked when it was opened.
- Telegram goes through its own, unguarded `Agent`: its URL is set by the
  operator, not by an API user, and may be a self-hosted Bot API server on a
  private network.
- Redirects are not followed (a 3xx is recorded as is), so an endpoint can't
  bounce a request to an address nobody checked.
- The tests play the DNS server themselves (the resolver is injected as
  `DNS_RESOLVER`), so they can make a name answer "public" first and "private"
  later. That attack test was red on the old code: the receiver got the signed
  webhook.

## Alternatives
- **Resolve first, then connect to the IP:** rewrite the URL to the checked
  address and keep the original `Host` header. It closes the gap too, but TLS
  would then check the certificate against an IP unless the server name is set by
  hand. Letting the connection do the lookup keeps the URL as the customer wrote
  it.
- **Check after connecting:** read the socket's remote address once it is open.
  By then the connection to the private address has been made, and the
  difference between "blocked" and "connection refused" tells an attacker which
  internal ports are open. The guarded lookup refuses before any connection
  starts.
- **An egress proxy or firewall rules** that only allow public addresses: the
  right extra layer in production, and it can sit on top of this one, but it is
  infrastructure outside this project.
