/**
 * A tiny webhook receiver for demos, and a reference for how receivers should
 * verify Hookrelay webhooks. It uses only node:crypto, no Hookrelay code, to
 * show that any language can do this.
 *
 *   WEBHOOK_SECRET=whsec_... npm run demo:receiver      # listens on :4000
 *
 * Optional: PORT=4001, FAIL_RATE=0.5 (answer 500 to half the requests).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';

const secret = process.env.WEBHOOK_SECRET;
const port = Number(process.env.PORT ?? 4000);
const failRate = Number(process.env.FAIL_RATE ?? 0);
const TOLERANCE_SECONDS = 5 * 60;

if (!secret?.startsWith('whsec_')) {
  console.error('Set WEBHOOK_SECRET to the endpoint secret (whsec_...).');
  process.exit(1);
}
const key = Buffer.from(secret.slice('whsec_'.length), 'base64');

/**
 * Delivery is at-least-once, so the same event can arrive twice. Receivers
 * dedupe on webhook-id (the event ID). A real app would store these in its
 * database, ideally in the same transaction as the work the event triggers.
 */
const processed = new Set<string>();

function verify(headers: IncomingHttpHeaders, rawBody: string): string | null {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (
    typeof id !== 'string' ||
    typeof timestamp !== 'string' ||
    typeof signatures !== 'string'
  ) {
    return 'missing webhook headers';
  }
  // Replay protection: a captured request stops working after 5 minutes.
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (Number.isNaN(age) || age > TOLERANCE_SECONDS) {
    return 'timestamp outside the 5-minute window';
  }

  const expected = createHmac('sha256', key)
    .update(`${id}.${timestamp}.${rawBody}`) // the RAW body, never re-serialised JSON
    .digest();
  const ok = signatures.split(' ').some((entry) => {
    const [version, signature] = entry.split(',');
    if (version !== 'v1' || !signature) return false;
    const received = Buffer.from(signature, 'base64');
    return (
      received.length === expected.length && timingSafeEqual(received, expected)
    );
  });
  return ok ? null : 'bad signature';
}

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const problem = verify(req.headers, rawBody);
    const time = new Date().toISOString().slice(11, 19);
    if (problem) {
      console.log(`${time}  ✗ rejected: ${problem}`);
      res.writeHead(401).end(problem);
      return;
    }

    const id = req.headers['webhook-id'] as string;
    if (processed.has(id)) {
      console.log(
        `${time}  ↺ duplicate ${id}, already processed, acknowledging`,
      );
      res.writeHead(200).end('duplicate');
      return;
    }
    if (Math.random() < failRate) {
      console.log(`${time}  ! simulating failure for ${id} (500)`);
      res.writeHead(500).end('simulated failure');
      return;
    }

    processed.add(id);
    const event = JSON.parse(rawBody) as { type: string; data: unknown };
    console.log(`${time}  ✓ ${event.type} ${id}`, JSON.stringify(event.data));
    res.writeHead(200).end('ok');
  });
}).listen(port, () => {
  console.log(
    `Demo receiver on http://localhost:${port} (fail rate ${failRate})`,
  );
});
