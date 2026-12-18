-- Seed for docs/perf/list-filter-indexes.md. Run on an empty, migrated scratch database,
-- then ANALYZE. Takes about 3 minutes.
-- 50k applications, created over the last 2 years (1 big tenant + 49,999 small ones)
INSERT INTO applications (id, name, api_key_hash, api_key_prefix, created_at, updated_at)
SELECT 'app_' || lpad(i::text, 6, '0'), 'app ' || i, md5('k' || i), 'hr_' || substr(md5('p' || i), 1, 6),
       date_trunc('milliseconds', now() - interval '730 days' + (i * interval '1 day' * 730 / 50000)), now()
FROM generate_series(1, 50000) i;

-- 3 endpoints for the big app, 1 each for 200 others
INSERT INTO endpoints (id, application_id, url, secret, created_at, updated_at)
SELECT 'ep_' || lpad(i::text, 6, '0'), CASE WHEN i <= 3 THEN 'app_000001' ELSE 'app_' || lpad((i + 100)::text, 6, '0') END,
       'https://example.com/hook/' || i, 'whsec_' || md5(i::text), now() - interval '100 days', now()
FROM generate_series(1, 203) i;

-- 1.5M events in the big app over 90 days; 'invoice.disputed' is rare (~0.01%)
INSERT INTO events (id, application_id, event_type, payload, created_at)
SELECT 'ev_' || lpad(i::text, 8, '0'), 'app_000001',
       CASE WHEN i % 10000 = 7 THEN 'invoice.disputed'
            ELSE (ARRAY['order.created','order.paid','order.shipped','user.signup','user.deleted'])[1 + i % 5] END,
       jsonb_build_object('n', i, 'note', 'x'),
       date_trunc('milliseconds', now() - interval '90 days' + (i * interval '90 days' / 1500000))
FROM generate_series(1, 1500000) i;

-- 200k events for the other apps (1,000 each in 200 apps)
INSERT INTO events (id, application_id, event_type, payload, created_at)
SELECT 'eo_' || lpad(i::text, 8, '0'), 'app_' || lpad((100 + 1 + i % 200)::text, 6, '0'), 'order.created',
       jsonb_build_object('n', i), date_trunc('milliseconds', now() - interval '90 days' + (i * interval '90 days' / 200000))
FROM generate_series(1, 200000) i;

-- 450k deliveries on endpoint ep_000001 (one per big-app event), status FAILED is rare (~0.05%), a few PENDING
INSERT INTO deliveries (id, event_id, endpoint_id, status, attempt_count, created_at, updated_at)
SELECT 'dl_' || lpad(i::text, 8, '0'), 'ev_' || lpad(i::text, 8, '0'), 'ep_000001',
       (CASE WHEN i % 2000 = 11 THEN 'FAILED' WHEN i % 5000 = 3 THEN 'PENDING' ELSE 'SUCCEEDED' END)::"DeliveryStatus",
       1, date_trunc('milliseconds', now() - interval '90 days' + (i * interval '90 days' / 1500000)), now()
FROM generate_series(1, 450000) i;

-- a second endpoint of the same size, so the table is not just one endpoint
INSERT INTO deliveries (id, event_id, endpoint_id, status, attempt_count, created_at, updated_at)
SELECT 'dm_' || lpad(i::text, 8, '0'), 'ev_' || lpad((i + 450000)::text, 8, '0'), 'ep_000002',
       (CASE WHEN i % 2000 = 11 THEN 'FAILED' ELSE 'SUCCEEDED' END)::"DeliveryStatus",
       1, date_trunc('milliseconds', now() - interval '90 days' + ((i + 450000) * interval '90 days' / 1500000)), now()
FROM generate_series(1, 450000) i;

ANALYZE;

-- ---- Scenario B (run after measuring scenario A) ----
-- Scenario B: another endpoint (ep_000003) had an outage, 500k of its deliveries are FAILED
INSERT INTO deliveries (id, event_id, endpoint_id, status, attempt_count, created_at, updated_at)
SELECT 'do_' || lpad(i::text, 8, '0'), 'ev_' || lpad((i + 900000)::text, 8, '0'), 'ep_000003', 'FAILED', 6,
       date_trunc('milliseconds', now() - interval '90 days' + ((i + 900000) * interval '90 days' / 1500000)), now()
FROM generate_series(1, 500000) i;
ANALYZE deliveries;
