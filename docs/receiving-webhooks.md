# Receiving webhooks

For developers whose server receives webhooks from Hookrelay: what arrives, how
to check that it is real, and what to answer.

## What arrives

Every request to an HTTP endpoint carries
[Standard Webhooks](https://www.standardwebhooks.com) headers:

| Header | Value |
|---|---|
| `webhook-id` | The event ID, the same on every retry. **Deduplicate on it.** |
| `webhook-timestamp` | Unix seconds when this attempt was sent |
| `webhook-signature` | `v1,<base64 HMAC-SHA256(key, "{id}.{timestamp}.{raw body}")>`; key = base64-decoded secret after `whsec_`. During a secret rotation it carries two space-separated signatures. |

Body:

```json
{ "id": "<event id>", "type": "order.paid", "timestamp": "2026-12-07T12:00:00.000Z", "data": { "orderId": 1001 } }
```

A Telegram endpoint gets a chat message instead, without these headers
([Telegram destination](api.md#telegram-destination)).

## Verifying a webhook

Verify against the **raw** body (before JSON parsing), compare in constant time,
and reject timestamps more than 5 minutes old or in the future (replay
protection). In Node, with no dependencies:

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret: string, headers: Record<string, string>, rawBody: string): boolean {
  const id = headers['webhook-id'], ts = headers['webhook-timestamp'];
  // Not `> 300`: a missing or garbled timestamp is NaN, and passes that.
  if (!(Math.abs(Date.now() / 1000 - Number(ts)) <= 300)) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest();
  return (headers['webhook-signature'] ?? '').split(' ').some((sig) => {
    const received = Buffer.from(sig.replace(/^v1,/, ''), 'base64');
    return received.length === expected.length && timingSafeEqual(received, expected);
  });
}
```

The official `standardwebhooks` libraries (many languages) work unchanged.

## Deduplicating

Delivery is at-least-once, so the same event can arrive twice. Deduplicate on
`webhook-id`: it is the event ID, the same on every retry and replay. Store the
IDs you have processed, ideally in the same transaction as the work the event
triggers.

## What your answer does

| Your server answers | Hookrelay |
|---|---|
| 2xx | marks the delivery as succeeded |
| 408, 429 or 5xx, or not at all (a timeout of 10 s by default, a connection or DNS error) | tries again later, up to 7 attempts by default, and waits longer if you send `Retry-After` |
| 410 Gone | stops: it disables the endpoint at once |
| any other 4xx, or a redirect (3xx) | does not try again: the delivery fails (dead letter) |

The details are in [How delivery works](delivery.md#retries-and-failures).

## A demo receiver

[`scripts/demo-receiver.ts`](../scripts/demo-receiver.ts) is a complete receiver
with deduplication: `WEBHOOK_SECRET=whsec_... npm run demo:receiver` (add
`FAIL_RATE=0.5` to watch retries).
