# 0006: API keys hashed with SHA-256, not bcrypt

**Status:** accepted

## Context
We must never store API keys in plaintext, and every request must find its
application quickly.

## Decision
Keys are `hr_` + 32 random bytes (base64url). We store `sha256(key)` with a
unique index, plus a short display prefix. The plaintext key is shown once, on
create or rotate.

## Why not bcrypt/argon2?
Those are slow on purpose because passwords are low-entropy: an attacker with
the hash can guess "summer2024" quickly. A 256-bit random key can't be guessed,
so a fast hash is just as safe. A fast, unsalted hash is also deterministic,
which lets us look up `WHERE api_key_hash = sha256(presented key)` in one indexed
query. bcrypt's per-row salt would mean checking every row.

## Replacing a key (#161)
Rotating used to stop the old key at once, so every event sent before the sender
had the new key was refused. So `rotate-key` can keep the old key for up to 168
hours:

- The old key's hash moves to a second unique column, `previous_api_key_hash`,
  with an end time. One `UPDATE` does the move (`previous_api_key_hash =
  api_key_hash`), so two rotations at once run one after the other on the row, and
  no key is lost or left valid by accident.
- A normal request does the same single lookup as before. Only when no current key
  matches does the guard look for a replaced one that is still valid. So a wrong
  key now costs two index lookups instead of one.
- One replaced key only. A second rotation ends the first overlap.
- `previous_key_last_used_at` answers "is anybody still sending with the old
  key?". It is written beside the request, not before it, and only for requests
  with the replaced key, at most once a minute. The condition is in the statement,
  and it takes the row with `SKIP LOCKED`: a write that finds the row held (by
  another such write, a rotation or a rename) does nothing instead of queueing
  with a database connection in hand. With a plain `UPDATE`, a held row made
  requests wait and shutdowns hang (the tests hold the row to show it).
- The default is still no overlap: after a leak the old key must stop at once, and
  that should not depend on remembering an option.

A table of keys, with any number of them active and each one revocable, would be
more flexible. It is also more to manage, and one replaced key is enough to switch
a sender over.

## A rotation must not wait (#178)

After a leak the old key has to stop now, while somebody keeps sending with it.
An event being inserted holds `FOR KEY SHARE` on its application's row until it
commits (the foreign key check). Postgres takes an `UPDATE` of a column with a
plain unique index for a change of the row's key, because a foreign key could
point at it, and takes `FOR UPDATE`, the one lock that conflicts with `FOR KEY
SHARE`. New events still get that lock while the `UPDATE` waits, so with a steady
stream there is no gap, and the old key worked for as long as its holder liked.

So the unique indexes on the two hashes are **partial** (`WHERE ... IS NOT
NULL`). A foreign key can't point at a partial index, so changing a hash is an
ordinary update, which goes together with `FOR KEY SHARE` ([row
locks](https://www.postgresql.org/docs/17/explicit-locking.html#LOCKING-ROWS)).
The hashes stay unique and the lookups use the same indexes. Prisma 7.10 doesn't
compare the `WHERE`, so `schema.prisma` keeps `@unique`; a test rotates while the
lock is held, so a plain index can't come back unnoticed.

Deleting an application does need `FOR UPDATE`: the row goes away. So `DELETE`
first replaces the key with one that nobody is given, and then has only the
requests that are already running to wait for.

## Related
- The admin key is compared in constant time (`timingSafeEqual` on two SHA-256
  digests, so the lengths match).
- Endpoint signing secrets **can't** be hashed: we need them to compute HMACs.
  They're encrypted at rest instead
  ([ADR 0011](0011-encrypt-secrets-at-rest.md)).
