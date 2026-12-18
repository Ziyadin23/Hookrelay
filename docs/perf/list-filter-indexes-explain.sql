-- The exact SQL Prisma issues for the three lists (copied from its query log), with literal values.
-- Run: psql -d <scratch db> -f this-file
\pset pager off
-- Cursors: the row ~ (n)th from the top of each list, as a client would send back
SELECT id AS ev_id, created_at AS ev_at FROM events WHERE application_id='app_000001' AND event_type='invoice.disputed' ORDER BY created_at DESC, id DESC OFFSET 75 LIMIT 1 \gset
SELECT id AS dl_id, created_at AS dl_at FROM deliveries WHERE endpoint_id='ep_000001' AND status='FAILED' ORDER BY created_at DESC, id DESC OFFSET 100 LIMIT 1 \gset
SELECT id AS ap_id, created_at AS ap_at FROM applications ORDER BY created_at DESC, id DESC OFFSET 30000 LIMIT 1 \gset

\echo '=== EVENTS ?eventType=invoice.disputed, first page'
EXPLAIN (ANALYZE, BUFFERS) SELECT id, event_type, payload, created_at FROM events WHERE (application_id = 'app_000001' AND event_type = 'invoice.disputed') ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET 0;
\echo '=== EVENTS ?eventType=invoice.disputed, later page'
EXPLAIN (ANALYZE, BUFFERS) SELECT id, event_type, payload, created_at FROM events WHERE (application_id = 'app_000001' AND event_type = 'invoice.disputed' AND created_at <= :'ev_at' AND (created_at < :'ev_at' OR (created_at = :'ev_at' AND id < :'ev_id'))) ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET 0;
\echo '=== EVENTS no filter (control), later page'
EXPLAIN (ANALYZE, BUFFERS) SELECT id, event_type, payload, created_at FROM events WHERE (application_id = 'app_000001' AND created_at <= :'ev_at' AND (created_at < :'ev_at' OR (created_at = :'ev_at' AND id < :'ev_id'))) ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET 0;

\echo '=== DELIVERIES ?status=FAILED, first page'
EXPLAIN (ANALYZE, BUFFERS) SELECT id, event_id, status::text, attempt_count, next_attempt_at, last_error, is_replay, completed_at, created_at FROM deliveries WHERE (endpoint_id = 'ep_000001' AND status = 'FAILED') ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET 0;
\echo '=== DELIVERIES ?status=FAILED, later page'
EXPLAIN (ANALYZE, BUFFERS) SELECT id, event_id, status::text, attempt_count, next_attempt_at, last_error, is_replay, completed_at, created_at FROM deliveries WHERE (endpoint_id = 'ep_000001' AND status = 'FAILED' AND created_at <= :'dl_at' AND (created_at < :'dl_at' OR (created_at = :'dl_at' AND id < :'dl_id'))) ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET 0;
\echo '=== DELIVERIES no filter (control), first page'
EXPLAIN (ANALYZE, BUFFERS) SELECT id, event_id, status::text, attempt_count, next_attempt_at, last_error, is_replay, completed_at, created_at FROM deliveries WHERE endpoint_id = 'ep_000001' ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET 0;

\echo '=== APPLICATIONS, first page'
EXPLAIN (ANALYZE, BUFFERS) SELECT id, name, api_key_prefix, created_at, updated_at FROM applications WHERE 1=1 ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET 0;
\echo '=== APPLICATIONS, later page (30,000 rows in)'
EXPLAIN (ANALYZE, BUFFERS) SELECT id, name, api_key_prefix, created_at, updated_at FROM applications WHERE (created_at <= :'ap_at' AND (created_at < :'ap_at' OR (created_at = :'ap_at' AND id < :'ap_id'))) ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET 0;
