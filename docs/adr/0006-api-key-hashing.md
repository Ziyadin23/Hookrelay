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

## Related
- The admin key is compared in constant time (`timingSafeEqual` on two SHA-256
  digests, so the lengths match).
- Endpoint signing secrets **can't** be hashed: we need them to compute HMACs.
  They're stored readable (a known limitation; encrypting them at rest is the
  production fix).
