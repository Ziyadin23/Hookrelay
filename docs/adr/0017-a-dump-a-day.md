# 0017: A dump of the database every day, not WAL archiving

**Status:** accepted

## Context
Postgres is the only source of truth (ADR 0001). Redis holds only reminders, which
the reconciler rebuilds. Nothing copied the database, so losing its disk lost
everything (#160). This is a one-server setup, run by one person.

## Decision
A `backup` service runs `pg_dump` once a day into a folder on the server, keeps a
week, and the person copies the files elsewhere. The other choice was WAL
archiving (point-in-time recovery): Postgres sends every change to a second place
as it happens.

A dump is one file that says what it holds. Restoring it is three commands, and
CI restores one on every change. Archiving needs a second machine or an object
store that is always reachable, credentials for it, a base backup now and then,
and checks that the chain of files has no gap. Each of these can fail quietly.

## Consequences
- A restore loses everything since the last dump, up to a day. `docs/deploy.md`
  says what that means for events and receivers.
- A dump reads the whole database once a day. This is fine at this size; with
  many gigabytes it would be time to archive the WAL instead.
- The backups are on the same server until someone copies them.
- `SECRETS_ENCRYPTION_KEY` is not in a dump, so a stolen dump can't be used to
  sign webhooks, and a restore needs the key kept elsewhere.
