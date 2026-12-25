# 0011: Signing secrets and bot tokens are encrypted at rest

**Status:** accepted

## Context
Endpoint signing secrets (`secret`, `previous_secret`) and Telegram bot tokens
were stored as plain text (#123). They have to stay readable: the worker computes
an HMAC with the secret and calls Telegram with the token, so they can't be hashed
like API keys ([ADR 0006](0006-api-key-hashing.md)). But any copy of the database
(a dump, a backup, a replica, a read-only SQL account, a SQL injection that only
reads) gave away every one of them. Whoever held it could sign forged webhooks
that receivers accept, and post as the bot.

## Decision
The API encrypts them with **AES-256-GCM** (`node:crypto`, no new dependency)
before they reach Postgres, and the worker decrypts them when it sends:

- **Stored form**, in the same text columns: `enc:v1:<base64(iv | tag |
  ciphertext)>`. Each value gets a fresh random 12-byte IV and a 16-byte
  authentication tag, whose length is checked. The prefix tells encrypted values
  from older plain ones, and leaves room for a `v2`.
- **Bound to the application.** The application ID is GCM's additional
  authenticated data, so a ciphertext copied into another application's row does
  not decrypt. Not the endpoint ID, which Prisma generates during the insert, and
  not the column, because a rotation copies `secret` into `previous_secret` inside
  one UPDATE (#84).
- **The key** is `SECRETS_ENCRYPTION_KEY` (32 random bytes in base64). Like
  `ADMIN_API_KEY`, the API and the worker need it to start. There is no fallback
  to storing plain text.
- **Changing the key:** `SECRETS_ENCRYPTION_KEY_PREVIOUS` is a second key, used
  only to decrypt. `npm run secrets:encrypt` rewrites every value that is not
  under the current key yet.
- **Rows from before** are read as they are. The same command encrypts them, in
  batches, while the service runs. Each write is a compare-and-swap on the values
  it read, so it can't undo a rotation or a `PATCH` made in between. It leaves
  `updated_at` alone: nothing the endpoint's owner can see has changed.

## When a value can't be decrypted
A wrong key, or a damaged or moved value, is the operator's fault and not the
receiver's. So in the worker nothing is sent and nothing is counted: no attempt,
no dead-letter, no failure streak, no auto-disable, no rate-limit token. The job
is put back with a delay that grows from 5s to 10 min (the pacing of an attempt
that can't be recorded, #82), and an error with IDs only is logged. Once the key
is right, the delivery goes out by itself.

That includes an unreadable *previous* secret during a rotation overlap. Signing
with the new secret alone would be refused by a receiver that has not switched
yet, and the failures would count against the endpoint. The price shows when a
key is lost: one rotation keeps the unreadable secret as the previous one, so the
deliveries go on waiting for its 24 hours. Rotating twice gets rid of it.

`GET /v1/endpoints/:id/secret` answers 500, without detail.

## What it protects, and what it doesn't
It protects against a leaked dump, backup or replica, and against read-only access
to the database.

It does not protect against:

- someone who controls an API or worker process, which has the key;
- someone who can **write** to the database. The binding to the application stops
  a copied ciphertext, not a writer who replaces an application's API key hash
  and reads its secrets through the API. Plain values are still accepted when
  read, so a writer can plant one too (they could already change the URL);
- plain copies from before. Encrypting a row doesn't remove the old value from
  earlier backups, the write-ahead log or disk space not reused yet. A secret
  that may have leaked has to be rotated.

The API still returns a signing secret to its owner. Event payloads and endpoint
URLs (which can carry a token of their own) are not encrypted.

## Consequences
- The key has to be backed up, apart from the database backups (a backup next to
  its key is as good as plain text), and kept as long as any backup that needs it.
- **If the key is lost, the secrets are lost.** Every endpoint needs a new secret
  (rotated twice, see above), and every Telegram endpoint its bot token again.
- Every API and worker process needs the same key.
- **An older version can't read encrypted values, and does not notice.** A worker
  from before this signs with the ciphertext, and sends it to Telegram as the bot
  token, so its deliveries are refused and fail for good. All old processes have
  to stop before new ones start, and there is no downgrade.
- Decrypting costs about 6 µs per attempt on a laptop (about 12 µs during a
  rotation overlap, which has two secrets). At 500 deliveries a second that is
  under 1% of one core, so nothing is cached.
- Random 12-byte IVs are safe for about 2^32 encryptions under one key (NIST SP
  800-38D). Values are only written when an endpoint is created, its secret or
  token changes, and by the command above.

## Alternatives
- **Hashing**, as for API keys: impossible, the worker needs the value itself.
- **`pgcrypto` in Postgres:** the key travels to the database with every statement
  that uses it, where statement logging (`log_statement`, the slow-query log)
  writes down bound parameters. The system that holds the data would also see the
  key.
- **A KMS with envelope encryption** (a data key for each value, wrapped by a key
  that never leaves the KMS): the production step beyond this, with access control
  and an audit trail. It adds a cloud dependency the project doesn't need.
- **Disk or volume encryption:** protects a stolen disk, but a `pg_dump`, a replica
  or a SQL session still reads plain text. Worth having as well, not instead.
