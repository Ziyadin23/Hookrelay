import { randomBytes } from 'node:crypto';

export const SECRET_PREFIX = 'whsec_';

/**
 * Standard Webhooks secret format: "whsec_" + base64 of 24 random bytes.
 * The HMAC key is the decoded bytes, not the string (see signing in Phase 2).
 */
export function generateEndpointSecret(): string {
  return SECRET_PREFIX + randomBytes(24).toString('base64');
}
