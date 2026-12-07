import { randomBytes } from 'node:crypto';

export const SECRET_PREFIX = 'whsec_';

/** Standard Webhooks secret format: "whsec_" + base64 of 24 random bytes. */
export function generateEndpointSecret(): string {
  return SECRET_PREFIX + randomBytes(24).toString('base64');
}

/**
 * The HMAC key is the decoded bytes, not the "whsec_..." string. That is what
 * the Standard Webhooks spec says, so receivers can use its official libraries.
 */
export function decodeSecret(secret: string): Buffer {
  const base64 = secret.startsWith(SECRET_PREFIX)
    ? secret.slice(SECRET_PREFIX.length)
    : secret;
  return Buffer.from(base64, 'base64');
}
