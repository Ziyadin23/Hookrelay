import { createHash } from 'node:crypto';

/**
 * A short identity for "what the client asked for", used to tell an honest
 * retry (same Idempotency-Key, same request) from a key reused by mistake
 * (same key, different request).
 *
 * It is computed from the incoming request, never from the stored jsonb:
 * Postgres reorders object keys in jsonb, so a fingerprint of the stored value
 * would not match one of the same request. Keys are sorted instead, so
 * `{a:1,b:2}` and `{b:2,a:1}` are the same request. Array order is kept, since
 * it is meaningful.
 *
 * It recurses, so the payload must already have passed `findJsonProblem`
 * (at most MAX_JSON_DEPTH levels deep): a payload thousands of levels deep
 * would overflow the stack here. EventBodyPipe sees to that, before anything
 * else touches the payload.
 */
export function requestFingerprint(
  eventType: string,
  payload: Record<string, unknown>,
): string {
  // A JSON array (not "type" + "payload" joined by a separator) so text can
  // never shift from one part into the other and give the same string.
  const canonical = JSON.stringify([eventType, sortKeys(payload)]);
  return createHash('sha256').update(canonical).digest('hex');
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, sortKeys(child)]),
    );
  }
  return value;
}
