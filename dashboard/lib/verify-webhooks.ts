/** What the dashboard shows next to an endpoint's signing secret. */

/**
 * The example of docs/receiving-webhooks.md, copied: lib/verify-webhooks.test.ts
 * fails if the two drift apart.
 */
export const VERIFY_SNIPPET = `import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret: string, headers: Record<string, string>, rawBody: string): boolean {
  const id = headers['webhook-id'], ts = headers['webhook-timestamp'];
  // Not \`> 300\`: a missing or garbled timestamp is NaN, and passes that.
  if (!(Math.abs(Date.now() / 1000 - Number(ts)) <= 300)) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(\`\${id}.\${ts}.\${rawBody}\`).digest();
  return (headers['webhook-signature'] ?? '').split(' ').some((sig) => {
    const received = Buffer.from(sig.replace(/^v1,/, ''), 'base64');
    return received.length === expected.length && timingSafeEqual(received, expected);
  });
}`;

export const VERIFY_DOCS_URL =
  'https://github.com/Ziyadin23/Hookrelay/blob/main/docs/receiving-webhooks.md#verifying-a-webhook';
