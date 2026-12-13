// k6 load test for event ingestion (POST /v1/events).
//
//   podman run --rm -i --network host -e ADMIN_API_KEY=... \
//     -v "$PWD/loadtest:/scripts:Z" grafana/k6 run /scripts/ingest.js
//
// Start the API with INGEST_RATE_LIMIT_PER_SECOND=0: this sends as one
// application, which the default per-application limit (100/s) would answer
// with 429 (the "status is 202" check then fails).
//
// MODE=open (default): a fixed arrival RATE of requests per second, whether or
//   not the server keeps up. This is how real traffic behaves, so its latency
//   numbers are honest.
// MODE=closed: VUS virtual users sending back-to-back, to find the maximum.
import http from 'k6/http';
import { check } from 'k6';

const API = __ENV.API_URL || 'http://localhost:3000';
const SINK = __ENV.SINK_URL || 'http://localhost:4100/hook';
const MODE = __ENV.MODE || 'open';
const DURATION = __ENV.DURATION || '60s';

export const options = {
  scenarios: {
    ingest:
      MODE === 'closed'
        ? {
            executor: 'constant-vus',
            vus: Number(__ENV.VUS || 50),
            duration: DURATION,
          }
        : {
            executor: 'constant-arrival-rate',
            rate: Number(__ENV.RATE || 500),
            timeUnit: '1s',
            duration: DURATION,
            preAllocatedVUs: 200,
            maxVUs: 1000,
          },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

/** One application with one endpoint pointing at the sink. */
export function setup() {
  const admin = {
    headers: {
      authorization: `Bearer ${__ENV.ADMIN_API_KEY}`,
      'content-type': 'application/json',
    },
  };
  const app = http.post(
    `${API}/v1/applications`,
    JSON.stringify({ name: `k6 ${Date.now()}` }),
    admin,
  );
  check(app, { 'application created': (r) => r.status === 201 });
  const apiKey = app.json('apiKey');
  const endpoint = http.post(
    `${API}/v1/endpoints`,
    JSON.stringify({ url: SINK, description: 'k6 sink' }),
    {
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
    },
  );
  check(endpoint, { 'endpoint created': (r) => r.status === 201 });
  return { apiKey };
}

export default function ({ apiKey }) {
  const body = JSON.stringify({
    eventType: 'order.paid',
    payload: {
      orderId: `${__VU}-${__ITER}`,
      amount: 4999,
      currency: 'USD',
      items: [{ sku: 'A-1', qty: 2 }],
    },
  });
  const res = http.post(`${API}/v1/events`, body, {
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
  });
  check(res, { 'status is 202': (r) => r.status === 202 });
}
