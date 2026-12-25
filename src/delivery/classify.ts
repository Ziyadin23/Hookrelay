import { AttemptOutcome } from '../generated/prisma/enums.js';
import type { SendResult } from './http-sender.js';

/**
 * Decides whether an attempt worked and, if not, whether trying again could help.
 *
 * | Result                                   | Outcome    | Why                                      |
 * |------------------------------------------|------------|------------------------------------------|
 * | 2xx                                      | SUCCESS    |                                          |
 * | 408, 429, 5xx                            | RETRYABLE  | receiver is overloaded or broken for now |
 * | timeout, DNS or connection error (no status) | RETRYABLE | network trouble is usually temporary  |
 * | 410 Gone                                 | PERMANENT  | and an HTTP endpoint is disabled too: it wants no more |
 * | other 4xx, 3xx                           | PERMANENT  | receiver rejected it; same request = same answer |
 * | URL that cannot be sent to (`invalidUrl`) | PERMANENT  | the same URL fails the same way every time |
 *
 * A receiver can also say how long to wait before a retry (Retry-After, see
 * retry-after.ts). That changes when the next attempt is, never whether there
 * is one.
 */
export function classify(
  result: Pick<SendResult, 'statusCode' | 'invalidUrl'>,
): AttemptOutcome {
  if (result.invalidUrl) return AttemptOutcome.PERMANENT_FAILURE;
  const status = result.statusCode;
  if (status === null) return AttemptOutcome.RETRYABLE_FAILURE;
  if (status >= 200 && status < 300) return AttemptOutcome.SUCCESS;
  if (status === 408 || status === 429 || status >= 500) {
    return AttemptOutcome.RETRYABLE_FAILURE;
  }
  return AttemptOutcome.PERMANENT_FAILURE;
}
