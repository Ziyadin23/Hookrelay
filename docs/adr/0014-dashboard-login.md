# 0014: One password and a stateless cookie for the dashboard

**Status:** accepted

## Context
The dashboard holds one application's API key, so whoever could open it could
read that application's events and payloads, replay deliveries and disable
endpoints (#130). It acts as that one application: there is nobody to tell apart.
It also has no database of its own, and gets no new dependency for this.

## Decision
**One password**, `DASHBOARD_PASSWORD`, at least 12 characters. Without it the
dashboard shows only what to set. `DASHBOARD_LOGIN=off` switches the login off on
purpose, for a dashboard behind a proxy that has its own.

**The session is the cookie, and nothing is stored.** It holds an expiry time, 12
hours ahead, and an HMAC-SHA256 over it. The key of the HMAC is derived from the
password with scrypt (N = 2^15, r = 8, p = 3, one of OWASP's settings), once per
process. So there is no second secret to set, a restart logs nobody out, and a
new password logs everybody out. The cookie is `HttpOnly`, `SameSite=Lax` and
`Secure` over HTTPS.

**The check is in `lib/api.ts`**, in front of every call. That module is the only
door to the API, and the only place that reads the API key. A page or Server
Action added later is covered without doing anything, and a request without a
session is redirected to the login page before anything is fetched.

**Guessing is slow.** Passwords are looked at one at a time and a wrong one is
answered after a second. At most five attempts are in line at once, the one being
looked at included; the rest are refused at once, without being looked at.

## Why the check is not in the proxy
Next.js can run code in front of every route: `proxy.ts`, called middleware until
Next 16. A login there is the usual example, and it was not enough:

- In March 2025 a request with a made-up `x-middleware-subrequest` header could
  make Next.js skip middleware altogether (CVE-2025-29927, fixed in 14.2.25 and
  15.2.3). Apps that only checked there were open.
- A proxy guards a list of paths. Server Actions are POSTs to page URLs, and a
  pattern that misses one leaves it open without any sign. Next's own
  authentication guide says to check as close to the data as possible.

The check in `lib/api.ts` costs one cookie read and one HMAC per API call.

## Consequences
- No users, roles or audit log: everyone who knows the password is the same.
- A session can't be taken back on its own. "Log out" deletes the cookie in that
  browser only. A copied cookie works until it expires, or until the password
  changes, which ends all sessions.
- Sessions don't renew: after 12 hours you log in again.
- Whoever gets a cookie can try passwords against its signature at home. scrypt
  makes each try cost about 0.3 s, which protects a good password and not a weak
  one. The salt is fixed (the key has to survive a restart), so work done against
  one installation also counts against another with the same password.
- One line for password attempts per process, not per address: a guesser gets
  about one try a second, and someone who floods it can keep the owner from
  logging in for as long as the flood lasts. A public dashboard wants a rate limit
  on `/login` in the proxy in front of it.
- What is protected is the data. A page that needs none from the API, such as the
  events page with a filter the API would refuse, still renders for anyone: it
  shows nothing of the application's.
- It does not encrypt the connection. Over plain HTTP the password and the cookie
  can be read on the way.

## Alternatives
- **User accounts (Auth.js or similar):** real identities, but a database or an
  identity provider to set up, for one application's one view.
- **HTTP Basic auth:** no code for a login page, but no log out either, and the
  browser sends the password with every request.
- **Sessions stored in Redis or Postgres:** they could be revoked one by one. The
  dashboard would need a store, which it doesn't have today.
- **A separate signing secret:** one more thing to set, and changing the password
  would no longer end the sessions.
- **Only an auth proxy:** a good answer when there already is one, which is what
  `DASHBOARD_LOGIN=off` is for. Too much to ask of someone trying the project.
