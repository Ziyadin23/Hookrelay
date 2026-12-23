import { readFileSync, existsSync } from 'node:fs';
const [run, label, rep, apiPool, workerPool] = process.argv.slice(2);
const read = (f) => (existsSync(`${run}/${f}`) ? readFileSync(`${run}/${f}`, 'utf8') : '');
const k6 = JSON.parse(read('k6.json') || '{}').metrics ?? {};
const count = (text, re) => (text.match(re) ?? []).length;
const api = read('api.log'), worker = read('worker.log');
const poolMax = (log) => { const m = [...log.matchAll(/POOLSTAT (\{.*\})/g)].map((x) => JSON.parse(x[1])); return { maxWaiting: Math.max(0, ...m.map((x) => x.maxWaiting)), peakTotal: Math.max(0, ...m.map((x) => x.total)) }; };
const pg = read('pg.jsonl').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const peak = (app, f) => Math.max(0, ...pg.map((s) => s.rows.filter((r) => r.app === app && f(r)).reduce((a, r) => a + r.n, 0)));
const lockWait = (app) => peak(app, (r) => r.wt === 'Lock');
const info = read('info.txt').trim().split('\n');
const sink = JSON.parse(read('sink-stats.json') || '{}');
const fails = (text) => ({
  unableToStartTx: count(text, /Unable to start a transaction/g),
  p2028: count(text, /P2028/g),
  txApiError: count(text, /Transaction API error/g),
  jobFailed: count(text, /"msg":"[^"]*failed|job failed|Job .* failed/gi),
});
console.log(JSON.stringify({
  label, rep, apiPool: Number(apiPool), workerPool: Number(workerPool), load: info.filter((l) => /load/.test(l)).map((l) => l.replace(/^.*load /, '')),
  rps: Math.round(k6.http_reqs?.rate ?? 0), reqs: k6.http_reqs?.count, failedRate: k6.http_req_failed?.value ?? k6.http_req_failed?.rate,
  checksFailed: k6.checks?.fails, p50: Math.round(k6.http_req_duration?.med ?? 0), p95: Math.round(k6.http_req_duration?.['p(95)'] ?? 0),
  delivered: sink.deliveries, deliveredPerS: sink.deliveriesPerSecond, e2e: sink.endToEndLatencyMs,
  apiErrors: fails(api), workerErrors: fails(worker),
  apiPool: poolMax(api), workerPool_: poolMax(worker),
  pgPeakTotalConns: Math.max(0, ...pg.map((s) => s.total)),
  pgPeakByApp: { api: peak('api', () => true), worker: peak('worker', () => true) },
  pgPeakActive: { api: peak('api', (r) => r.state === 'active'), worker: peak('worker', (r) => r.state === 'active') },
  pgPeakLockWait: { api: lockWait('api'), worker: lockWait('worker') },
}));
