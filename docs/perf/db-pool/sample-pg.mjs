// Samples pg_stat_activity once a second: connections by application_name, state and wait_event.
import { createRequire } from 'node:module';
import { appendFileSync } from 'node:fs';
const pg = createRequire(process.cwd() + '/')('pg');
const [out, seconds] = [process.argv[2], Number(process.argv[3])];
const c = new pg.Client({ connectionString: 'postgresql://hookrelay:hookrelay@localhost:5432/hookrelay_load?application_name=sampler' });
await c.connect();
for (let i = 0; i < seconds; i++) {
  const r = await c.query(`SELECT application_name app, state, wait_event_type wt, wait_event we, count(*)::int n
    FROM pg_stat_activity WHERE datname = 'hookrelay_load' AND pid <> pg_backend_pid() GROUP BY 1,2,3,4`);
  const total = (await c.query(`SELECT count(*)::int n FROM pg_stat_activity`)).rows[0].n;
  appendFileSync(out, JSON.stringify({ t: i, total, rows: r.rows }) + '\n');
  await new Promise((r) => setTimeout(r, 1000));
}
await c.end();
