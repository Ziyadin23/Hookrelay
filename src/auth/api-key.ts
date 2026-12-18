import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const API_KEY_PREFIX = 'hr_';

/** What a request is told when its key matches no application. */
export const INVALID_API_KEY_MESSAGE = 'Invalid API key';

export interface GeneratedApiKey {
  /** Shown to the user exactly once. Never stored. */
  key: string;
  /** What we store and look up by. */
  hash: string;
  /** First characters of the key, safe to display ("hr_3fA9k2xQ"). */
  prefix: string;
}

/**
 * SHA-256, not bcrypt: bcrypt is deliberately slow because passwords are
 * guessable. Our keys are 32 random bytes (256 bits) and can't be brute-forced,
 * so a fast hash is safe. Being deterministic, it also lets us find the
 * application with a single indexed lookup: WHERE api_key_hash = sha256(key).
 */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function generateApiKey(): GeneratedApiKey {
  const key = API_KEY_PREFIX + randomBytes(32).toString('base64url');
  return { key, hash: hashApiKey(key), prefix: key.slice(0, 11) };
}

export function looksLikeApiKey(value: string): boolean {
  return value.startsWith(API_KEY_PREFIX);
}

/**
 * Compares two secrets in constant time, so response timing doesn't reveal how
 * many leading characters were right. Hashing first gives both buffers the same
 * length, which timingSafeEqual requires.
 */
export function secretsEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Extracts the token from an `Authorization: Bearer <token>` header. */
export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  return token;
}
