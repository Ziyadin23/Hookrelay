import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const REQUEST_ID_HEADER = 'X-Request-Id';
/** Accept a caller's ID only if it is short and plain, so it can't break log lines. */
const VALID_REQUEST_ID = /^[\w.:-]{1,128}$/;

/**
 * Every request gets an ID: the caller's X-Request-Id if it sends a sane one
 * (so a request can be traced across services), otherwise a new UUID. It is
 * echoed in the response and attached to every log line of that request.
 */
export function assignRequestId(
  req: IncomingMessage,
  res: ServerResponse,
): string {
  const incoming = req.headers['x-request-id'];
  const id =
    typeof incoming === 'string' && VALID_REQUEST_ID.test(incoming)
      ? incoming
      : randomUUID();
  res.setHeader(REQUEST_ID_HEADER, id);
  return id;
}
