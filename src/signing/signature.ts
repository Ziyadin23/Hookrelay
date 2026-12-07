import { createHmac, timingSafeEqual } from 'node:crypto';
import { decodeSecret } from './secret.js';

/**
 * Standard Webhooks signing (https://www.standardwebhooks.com).
 *
 *   webhook-id:        the event ID: the same on every retry, so receivers can dedupe
 *   webhook-timestamp: Unix seconds when THIS attempt was sent
 *   webhook-signature: "v1," + base64(HMAC-SHA256(key, "{id}.{timestamp}.{body}"))
 *
 * The id and timestamp are inside the signed content, so an attacker can't
 * replay an old body with a fresh timestamp: changing either breaks the signature.
 */
export function sign(
  secret: string,
  msgId: string,
  timestampSeconds: number,
  body: string,
): string {
  const mac = createHmac('sha256', decodeSecret(secret))
    .update(`${msgId}.${timestampSeconds}.${body}`)
    .digest('base64');
  return `v1,${mac}`;
}

/**
 * Headers for one attempt. Pass several secrets during a rotation: the header
 * then carries one signature per secret ("v1,<new> v1,<old>"), and a receiver
 * holding either secret accepts the request.
 */
export function webhookHeaders(
  secrets: string | readonly string[],
  msgId: string,
  body: string,
  now: Date = new Date(),
): Record<string, string> {
  const timestamp = Math.floor(now.getTime() / 1000);
  const all = typeof secrets === 'string' ? [secrets] : secrets;
  return {
    'webhook-id': msgId,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': all
      .map((secret) => sign(secret, msgId, timestamp, body))
      .join(' '),
  };
}

export class WebhookVerificationError extends Error {}

export interface VerifyOptions {
  /** Reject messages whose timestamp is further than this from now. Default 300 (5 min). */
  toleranceSeconds?: number;
  now?: Date;
}

type Headers = Record<string, string | string[] | undefined>;

/**
 * Receiver-side helper: throws WebhookVerificationError unless the request is
 * authentic and fresh; returns the parsed JSON body otherwise.
 *
 * `rawBody` must be the exact bytes received, before any JSON parsing: re-serialising
 * parsed JSON can change whitespace or key order and break the signature.
 */
export function verifyWebhook(
  secret: string,
  headers: Headers,
  rawBody: string,
  { toleranceSeconds = 300, now = new Date() }: VerifyOptions = {},
): unknown {
  const msgId = header(headers, 'webhook-id');
  const timestampHeader = header(headers, 'webhook-timestamp');
  const signatureHeader = header(headers, 'webhook-signature');
  if (!msgId || !timestampHeader || !signatureHeader) {
    throw new WebhookVerificationError('Missing required headers');
  }

  const timestamp = Number(timestampHeader);
  if (!Number.isInteger(timestamp)) {
    throw new WebhookVerificationError('Invalid timestamp');
  }
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (timestamp < nowSeconds - toleranceSeconds) {
    throw new WebhookVerificationError('Message timestamp too old');
  }
  if (timestamp > nowSeconds + toleranceSeconds) {
    throw new WebhookVerificationError('Message timestamp too new');
  }

  const expected = Buffer.from(
    sign(secret, msgId, timestamp, rawBody).slice('v1,'.length),
  );
  // Several space-separated signatures are allowed, e.g. old and new secret
  // during a rotation. One valid v1 signature is enough.
  const valid = signatureHeader.split(' ').some((entry) => {
    const [version, signature] = entry.split(',');
    if (version !== 'v1' || !signature) return false;
    const received = Buffer.from(signature);
    return (
      received.length === expected.length && timingSafeEqual(received, expected)
    );
  });
  if (!valid) {
    throw new WebhookVerificationError('No matching signature found');
  }

  return JSON.parse(rawBody);
}

function header(headers: Headers, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}
