# Indexes for the list filters (#57)

Three list endpoints had a filter or a sort that no index served:

| Endpoint | Query shape | Index before |
| --- | --- | --- |
| `GET /v1/events?eventType=` | `application_id = ? AND event_type = ? ORDER BY created_at DESC, id DESC` | `(application_id, created_at)` |
| `GET /v1/endpoints/:id/deliveries?status=` | `endpoint_id = ? AND status = ? ORDER BY created_at DESC, id DESC` | `(endpoint_id, created_at)` |
| `GET /v1/applications` (admin) | `ORDER BY created_at DESC, id DESC` | none |

Every list pages with a keyset cursor (`src/common/pagination.ts`), so a page is
`WHERE <filter> [AND created_at <= x AND (created_at < x OR id < y)] ORDER BY created_at DESC, id DESC LIMIT 21`.
The goal: Postgres reads one page straight off an index, in order, and stops.

## How it was measured

A scratch database, migrated with `prisma migrate deploy`, filled by
[the seed](list-filter-indexes-seed.sql) (`generate_series`, about 3 minutes):

- 50,000 applications, spread over 2 years.
- One big application with 1.5M events over 90 days. `invoice.disputed` is rare
  (150 of them, 0.01%); there are 5 common types. 200k more events spread over other applications.
- Scenario A: 900k deliveries on two endpoints, `FAILED` is rare (0.05%, 450 rows in the whole table).
- Scenario B: then one other endpoint has an outage and gets 500k `FAILED` deliveries.

Then `ANALYZE`, and `EXPLAIN (ANALYZE, BUFFERS)` on the exact SQL Prisma sends
(copied from its query log, with the values filled in): first page, and a later page
with a cursor taken from the middle of the list. The script is
[list-filter-indexes-explain.sql](list-filter-indexes-explain.sql). The other queries Prisma
runs for a page (`deliveries WHERE event_id IN (...)`, `events WHERE id IN (...)`) are
primary-key or `event_id` lookups for 21 ids and were already indexed.

Timings come from one laptop with other jobs running, so treat them as orders of
magnitude. The first run of a query also pays for cold cache reads.

## Before and after

| Query | Before | After |
| --- | --- | --- |
| events `?eventType=` first page | 693 ms (3.3 s on a busier run) | 0.2 ms |
| events `?eventType=` later page | 135 ms | 0.2 ms |
| deliveries `?status=FAILED`, A: first / later page | 4.9 ms / 0.7 ms | (not re-run, see below) |
| deliveries `?status=FAILED`, B: first / later page | 16 ms / 120 ms | 0.3 ms / 0.2 ms |
| applications first / later page (30k in) | 33 ms / 17 ms | 0.04 ms / 0.07 ms |
| controls: unfiltered events and deliveries lists | 0.2 to 1.2 ms | unchanged |

### Events `?eventType=`

Before: no index has `event_type`, so Postgres walks `events_created_at_idx` from the
newest row backwards, opens each heap row, and throws away everything that is not this
application and type. `Rows Removed by Filter: 566617` (per worker) to find 21 rows.
On a later page it gives up on the index and reads the whole table:

```
Parallel Index Scan Backward using events_created_at_idx on events
  Filter: ((application_id = 'app_000001') AND (event_type = 'invoice.disputed'))
  Rows Removed by Filter: 566617
Execution Time: 693.042 ms
...
Parallel Seq Scan on events        (later page)
  Rows Removed by Filter: 566642
Execution Time: 134.712 ms
```

After: one index range scan, no filter, no sort, stops after 21 rows:

```
Index Scan Backward using events_application_id_event_type_created_at_id_idx on events
  Index Cond: ((application_id = 'app_000001') AND (event_type = 'invoice.disputed'))
Execution Time: 0.213 ms
```

### Deliveries `?status=FAILED`

The existing `(status, next_attempt_at)` index (used by the reconciler) is a second
way in. In scenario A it is good enough, because only 450 rows in the whole table
are `FAILED`, so Postgres fetches those, drops the other endpoint's, and sorts 225:

```
Index Scan using deliveries_status_next_attempt_at_idx on deliveries
  Index Cond: (status = 'FAILED')   Filter: (endpoint_id = 'ep_000001')
Execution Time: 4.888 ms
```

That only works while `FAILED` is rare everywhere. Once one endpoint has an outage
(scenario B), the planner switches to walking `(endpoint_id, created_at)` and checking
`status` on the heap rows. It read 44,000 rows to find 21, and a deeper page costs more:

```
Index Scan Backward using deliveries_endpoint_id_created_at_idx on deliveries
  Index Cond: (endpoint_id = 'ep_000001')   Filter: (status = 'FAILED')
  Rows Removed by Filter: 43968           Execution Time: 15.763 ms
...later page:  Rows Removed by Filter: 43979   Execution Time: 119.590 ms
```

After (scenario B): `Index Scan Backward using deliveries_endpoint_id_status_created_at_id_idx`
with only an `Index Cond`, 0.27 ms and 0.23 ms. I did not re-run scenario A with the new
index; the cost of the old plan there depends on how many `FAILED` rows the whole
service has, which is exactly what the new index removes from the picture.

### Applications

No index on `created_at`, so every page reads all 50,000 rows and sorts them (top-N
heapsort) to return 21. The cost grows with the number of applications.
After: `Index Scan Backward using applications_created_at_id_idx`, 21 rows read.

```
Seq Scan on applications   Sort Key: created_at DESC, id DESC   Execution Time: 32.599 ms
```

## Decision per filter

| Filter | Decision | Why |
| --- | --- | --- |
| events `eventType` | add `(application_id, event_type, created_at, id)` | 0.7 to 3 s for the first page of a rare type. |
| deliveries `status` | add `(endpoint_id, status, created_at, id)` | Fine only while failures are rare table-wide; an outage on one endpoint makes it 100+ ms for everyone else. The DLQ view is the one you open during an outage. |
| applications list | add `(created_at, id)` | Sorts the whole table on every page. Small table, but it is the only list that grows without a tenant filter. |

Column order: equality columns first (`application_id`, `event_type`), then the sort
columns in the order of the `ORDER BY`. The index is ascending and Postgres reads it
backwards for `DESC`. `id` is in the index so ties on `created_at` come out in the right
order without a sort step, and so the cursor condition can be checked inside the index.

### Existing indexes: kept

- `events (application_id, created_at)`: still serves the unfiltered list. The new index can't, because `event_type` sits between the two columns. Confirmed by the control plans.
- `deliveries (endpoint_id, created_at)`: still serves the unfiltered deliveries list (same reason).
- `deliveries (status, next_attempt_at)`: the reconciler's query, unrelated.
- `events (created_at)`: the retention job.

Nothing was dropped. Cost of the new ones: space (`events` index 117 MB for 1.7M rows,
`deliveries` 79 MB for 1.4M rows, `applications` 2 MB) and slower writes: a bulk insert of
200k events took 7.0 s without the new events index and 8.4 to 11.9 s with it. Ingest
inserts one event at a time, so each pays one extra index insert.
Creating them on the seeded data took 3.6 s (`events`) and 4.9 s (`deliveries`).

## Production rollout

`prisma migrate` runs each migration inside a transaction, and `CREATE INDEX
CONCURRENTLY` can't run in one, so the migration uses plain `CREATE INDEX`. A plain
`CREATE INDEX` blocks writes to the table until it finishes (about 4 s on 1.7M rows here,
longer on a big production table). For a large `events` or `deliveries` table, create
the indexes by hand first with `CREATE INDEX CONCURRENTLY IF NOT EXISTS <same name> ...`
using the same SQL as the migration, then deploy; the migration's plain `CREATE INDEX`
would then fail on the existing name, so run `prisma migrate resolve --applied
<migration name>` instead of deploying that migration. At this project's size the
plain version is fine.

## Guard

`test/list-indexes.e2e-spec.ts` checks `pg_indexes` for the three index names and their
column order, so a schema clean-up can't drop them quietly.
</parameter>
</invoke>
