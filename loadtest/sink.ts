/**
 * A receiver that answers 200 immediately and measures, so a load test measures
 * Hookrelay rather than the receiver. For every webhook it records the delay
 * between the event being accepted (the envelope's `timestamp`) and its arrival:
 * end-to-end delivery latency. GET /stats reports it; POST /reset clears it.
 *
 *   node loadtest/sink.ts            # :4100
 */
import { createServer } from 'node:http';

const port = Number(process.env.PORT ?? 4100);
let first = 0;
let last = 0;
let latencies: number[] = [];

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[
    Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  ];
}

createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/stats') {
    const sorted = [...latencies].sort((a, b) => a - b);
    const spanSeconds = first ? (last - first) / 1000 : 0;
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        deliveries: latencies.length,
        spanSeconds,
        deliveriesPerSecond:
          spanSeconds > 0 ? Math.round(latencies.length / spanSeconds) : 0,
        endToEndLatencyMs: {
          p50: percentile(sorted, 50),
          p95: percentile(sorted, 95),
          p99: percentile(sorted, 99),
          max: sorted.at(-1) ?? 0,
        },
      }),
    );
    return;
  }
  if (req.method === 'POST' && req.url === '/reset') {
    first = last = 0;
    latencies = [];
    res.writeHead(204).end();
    return;
  }
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const now = Date.now();
    first ||= now;
    last = now;
    try {
      const { timestamp } = JSON.parse(Buffer.concat(chunks).toString()) as {
        timestamp: string;
      };
      latencies.push(now - new Date(timestamp).getTime());
    } catch {
      // not a webhook envelope; ignore
    }
    res.writeHead(200).end('ok');
  });
}).listen(port, () => console.log(`sink on :${port}`));
