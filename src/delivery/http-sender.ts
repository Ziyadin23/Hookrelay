import { type Dispatcher, fetch, type Response } from 'undici';
import { findBlockedAddressError } from '../security/guarded-lookup.js';
import { unsendableUrlReason } from '../security/url-syntax.js';
import { parseRetryAfter } from './retry-after.js';

export const MAX_STORED_RESPONSE_BYTES = 1024;

export interface SendRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  /**
   * The connection pool (an undici Agent) the request goes through. It decides
   * how the host name is resolved, which is where the SSRF guard sits: see
   * createGuardedLookup. Always passed, never the process-wide default, so what
   * is guarded is visible at the call site.
   */
  dispatcher: Dispatcher;
}

/** What happened on the wire. Never throws: every outcome is data to record. */
export interface SendResult {
  /** null when no HTTP response arrived (timeout, DNS failure, connection refused). */
  statusCode: number | null;
  responseTimeMs: number;
  /** First 1 KB of the response, for debugging in the dashboard. */
  responseBody: string | null;
  error: string | null;
  /**
   * How long the receiver asked us to wait before trying again (its Retry-After
   * header, or Telegram's retry_after). Only set when it sent one we can read.
   */
  retryAfterMs?: number;
  /**
   * The SSRF guard refused the address the host resolves to, so nothing was
   * sent. Only ever set to true, and decided by the refusal's code, never by
   * the text of `error`. A private address won't become public by retrying.
   */
  blocked?: true;
  /**
   * The URL cannot be parsed, or uses a port fetch refuses, so nothing was
   * sent. Only ever set to true, and decided by unsendableUrlReason, never by
   * the text of `error`. The same URL fails the same way every time.
   */
  invalidUrl?: true;
  /**
   * The private address behind `blocked`, for the worker's log. Never stored
   * and never part of `error`: a tenant can read the attempts.
   */
  blockedAddress?: string;
}

/** An attempt the SSRF guard refused: it never left. */
export function blockedResult(
  message: string,
  responseTimeMs = 0,
  address?: string,
): SendResult {
  return {
    statusCode: null,
    responseTimeMs,
    responseBody: null,
    error: storableText(`Blocked: ${message}`),
    blocked: true,
    ...(address ? { blockedAddress: address } : {}),
  };
}

/**
 * POSTs one webhook with undici's fetch, through the given Agent.
 * - The timeout covers the whole exchange, including reading the response.
 * - Redirects are not followed (redirect: 'manual'); a 3xx is recorded as is.
 *   Following redirects would let an endpoint bounce us to an address we
 *   never validated.
 */
export async function sendWebhook(request: SendRequest): Promise<SendResult> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const problem = unsendableUrlReason(request.url);
  if (problem) {
    return {
      statusCode: null,
      responseTimeMs: elapsed(),
      responseBody: null,
      error: storableText(problem),
      invalidUrl: true,
    };
  }
  try {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(request.timeoutMs),
      dispatcher: request.dispatcher,
    });
    const responseBody = await readStart(response, MAX_STORED_RESPONSE_BYTES);
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    return {
      statusCode: response.status,
      responseTimeMs: elapsed(),
      responseBody,
      error: null,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  } catch (error) {
    const block = findBlockedAddressError(error);
    if (block) return blockedResult(block.message, elapsed(), block.address);
    return {
      statusCode: null,
      responseTimeMs: elapsed(),
      responseBody: null,
      error: storableText(describeError(error, request.timeoutMs)),
    };
  }
}

/** Reads at most `maxBytes` of the body, then stops: a receiver can't make us buffer 1 GB. */
async function readStart(
  response: Response,
  maxBytes: number,
): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    // The status code already arrived; a body cut short doesn't change the outcome.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const text = Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
  return text.length > 0 ? storableText(text) : null;
}

/**
 * Postgres `text` can't hold a NUL character (error 22021). A receiver answering
 * with binary or NUL-padded bytes would make the attempt impossible to record,
 * so the worker would resend forever. Replace NULs with U+FFFD, the same
 * character UTF-8 decoding already uses for bytes it can't read.
 */
export function storableText(text: string): string {
  return text.replaceAll('\u0000', '\uFFFD');
}

interface ErrorLike {
  name?: string;
  message?: string;
  code?: string;
  cause?: ErrorLike;
  /** AggregateError: e.g. "localhost" tried both ::1 and 127.0.0.1. */
  errors?: ErrorLike[];
}

/**
 * Turns fetch's errors into a short, readable reason. Reads properties instead
 * of using `instanceof Error`, which is false for errors from another JS realm
 * (e.g. Node's own network errors seen from inside Jest's sandbox).
 */
export function describeError(error: unknown, timeoutMs: number): string {
  if (typeof error !== 'object' || error === null) return String(error);
  const { name, message, cause } = error as ErrorLike;
  if (name === 'TimeoutError') return `Timeout after ${timeoutMs}ms`;
  // fetch wraps network errors: TypeError('fetch failed', { cause: { code, message } }).
  if (cause?.code) {
    // An AggregateError has an empty message; its inner errors hold the detail.
    const detail =
      cause.message || cause.errors?.find((e) => e.message)?.message;
    return detail ? `${cause.code}: ${detail}` : cause.code;
  }
  return cause?.message ?? message ?? 'Unknown error';
}
