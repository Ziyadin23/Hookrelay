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
 * | other 4xx, 3xx                           | PERMANENT  | receiver rejected it; same request = same answer |
 * | URL that cannot be sent to (`invalidUrl`) | PERMANENT  | the same URL fails the same way every time |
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
