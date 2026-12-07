# 0007: Cursor pagination

**Status:** accepted

## Context
Events and deliveries are tables that keep growing and are written constantly.

## Decision
`?limit=&cursor=<id>` returns `{ data, nextCursor }`, ordered by
`(createdAt desc, id desc)`. `id` breaks ties between rows with the same
timestamp.

## Why not `?page=N`?
- `OFFSET 10000` still reads and discards 10,000 rows, so it gets slower with
  every page.
- If new events arrive between two page loads, offsets shift: you see rows twice
  or skip them. A cursor continues from a fixed row.

## Consequences
- No "jump to page 37" and no total count. For an activity feed nobody needs
  them.
- Every list index starts with the scope column and then `created_at` (e.g.
  `(application_id, created_at)`).
