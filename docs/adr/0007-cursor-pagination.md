# 0007: Cursor pagination

**Status:** accepted (the cursor format changed in #45, see "What changed")

## Context
Events and deliveries are tables that keep growing and are written constantly.

## Decision
`?limit=&cursor=<nextCursor>` returns `{ data, nextCursor }`, newest first,
ordered by `(createdAt desc, id desc)`. `id` breaks ties between rows with the
same timestamp. `nextCursor` is `null` when there are no more rows.

The cursor is **opaque**. It is the position of the last row of the page: its
`createdAt` (epoch milliseconds) and its `id`, written `<ms>:<id>` and base64url
encoded. The next page is every row strictly after that position:
`(createdAt, id) < (the cursor's)`. That condition is merged into the list's own
`where`, which also carries the tenant filter (`applicationId`).

Clients pass `nextCursor` back unchanged and never build or read it, so its
format may change. A malformed cursor is a 400.

## What changed
The first version used the last row's `id` as the cursor, with Prisma's
`cursor: { id }, skip: 1`. That has to find the row again, and it failed two
ways (#45):

- If the row had been deleted since the previous page (an endpoint removed, an
  event purged by retention), Prisma found no position and returned an empty
  page with `nextCursor: null`. The client believed the list had ended while
  rows remained.
- Prisma looked the row up without the tenant filter, so another application's
  id was accepted as a position, and `skip: 1` then dropped one of the caller's
  own rows.

A position doesn't need its row. The new cursor never reads it, so the row may
be gone, and a cursor from another tenant is only a place in this tenant's list.
Cursors from the first version were row ids, so they now get a 400.

## Why not `?page=N`?
- `OFFSET 10000` still reads and discards 10,000 rows, so it gets slower with
  every page.
- If new events arrive between two page loads, offsets shift: you see rows twice
  or skip them. A cursor continues from a fixed position.

## Consequences
- No "jump to page 37" and no total count. For an activity feed nobody needs
  them.
- `createdAt` must survive the round trip exactly. It is `timestamp(3)` in all
  four paginated tables, which is exactly the epoch milliseconds a JS `Date`
  holds.
- The query carries a redundant `createdAt <= cursor` next to the `OR` that does
  the real work. Postgres can start an index scan from a plain range but not
  from an `OR`, so without it every page reads and throws away all the rows
  between the newest one and the cursor. Measured on 500k events (400k in one
  tenant), a page in the middle of the list cost 7,417 buffers and one near the
  oldest row 14,801. With the bound it is 6 at any depth. No functional test can
  see the bound missing, so a unit test pins it.
- Each list needs an index that matches its filter and then `created_at`, so a
  page is one index range scan. Which indexes exist, and the measurements behind
  them: [`docs/perf/list-filter-indexes.md`](../perf/list-filter-indexes.md).
- `pageArgs(query, where)` takes the list's filter as a required argument. The
  cursor condition and the tenant filter have to end up in one `where`, and a
  second `where` key next to `...pageArgs()` would silently replace one of them.
