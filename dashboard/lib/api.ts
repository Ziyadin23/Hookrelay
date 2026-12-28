import 'server-only'; // build fails if this module (and the API key) reaches the browser

import { readFileSync } from 'node:fs';
import { requireSession } from './session.ts';
import type {
  Attempt,
  DeliveryStatus,
  DeliverySummary,
  Endpoint,
  EndpointDelivery,
  EventDetail,
  EventListItem,
  Page,
  Stats,
} from './types';

export class ApiError extends Error {
  readonly status: number;
  /** What was said, one message each: a 400 from validation can have several. */
  readonly messages: string[];

  // Not `readonly status` in the parameters: Node, which runs the tests,
  // can't strip that TypeScript shorthand.
  constructor(status: number, message: string, messages = [message]) {
    super(message);
    this.status = status;
    this.messages = messages;
  }
}

// The key, or else the file that holds it (the convention for Docker secrets).
// The file is read on every call: it may appear after the dashboard has started,
// as in the demo (docker-compose.demo.yml).
function readApiKey(): string | undefined {
  const { HOOKRELAY_API_KEY: key, HOOKRELAY_API_KEY_FILE: file } = process.env;
  if (key || !file) return key;
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return undefined; // config() says so, naming the file
  }
}

function config() {
  const baseUrl = process.env.HOOKRELAY_API_URL;
  const apiKey = readApiKey();
  const file = process.env.HOOKRELAY_API_KEY_FILE;
  if (!apiKey && file) {
    throw new ApiError(
      0,
      `Can't read an API key from HOOKRELAY_API_KEY_FILE (${file}). If everything has just started, try again in a few seconds.`,
    );
  }
  if (!baseUrl || !apiKey) {
    throw new ApiError(
      0,
      'Set HOOKRELAY_API_URL and HOOKRELAY_API_KEY (see dashboard/.env.example).',
    );
  }
  return { baseUrl: baseUrl.replace(/\/$/, ''), apiKey };
}

// How long one API call may take, from sending the request to reading the last
// byte of the answer. Without a limit, an API that accepts the connection and
// then hangs (a stalled database, say) holds the page request open for minutes,
// and every AutoRefresh refresh piles up behind it. Each call but one (below)
// is one small query (a page of at most 100 rows) or one small write, so 10 s
// is far more than a healthy API needs, and short enough that the error shows
// up while someone is still waiting.
export const API_TIMEOUT_MS = 10_000;

// Deleting an endpoint is the one call that can take long: the API deletes the
// whole delivery history before it answers, about half a minute for a million
// deliveries (docs/api.md).
export const DELETE_TIMEOUT_MS = 60_000;

// A call that hit the limit rejects with a DOMException named TimeoutError,
// from fetch() and from reading the body alike (checked on Node 22 and 26).
// Matched by `name`, not `instanceof`, like the API's describeError does: an
// error from another JS realm is not `instanceof Error`.
function isTimeout(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'TimeoutError'
  );
}

// Status 0: no answer came, so there is no HTTP status to pass on.
function unreachable(
  error: unknown,
  baseUrl: string,
  timeoutMs: number,
): ApiError {
  return new ApiError(
    0,
    isTimeout(error)
      ? `The Hookrelay API at ${baseUrl} timed out after ${timeoutMs / 1000} s.`
      : `Can't reach the Hookrelay API at ${baseUrl}.`,
  );
}

// The only way out to the API, and so where the login is checked: a page or
// Server Action added later can't forget it.
async function request<T>(
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  await requireSession(); // no session: redirect('/login'), and no call
  const { baseUrl, apiKey } = config();
  const timeoutMs = init.timeoutMs ?? API_TIMEOUT_MS;
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(init.body !== undefined
          ? { 'content-type': 'application/json' }
          : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      cache: 'no-store', // always show live state
      signal: AbortSignal.timeout(timeoutMs), // also covers reading the body
    });
  } catch (error) {
    throw unreachable(error, baseUrl, timeoutMs);
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      message?: string | string[];
    } | null;
    // One message, or, from the API's validation, a list of them.
    const messages = [body?.message ?? response.statusText].flat();
    throw new ApiError(response.status, messages.join('; '), messages);
  }
  // DELETE answers 204: there is no body to read.
  if (response.status === 204) return undefined as T;
  try {
    return (await response.json()) as T;
  } catch (error) {
    // The headers came, then the body stalled until the timeout. Any other
    // failure (invalid JSON, say) is not about the timeout and passes through.
    throw isTimeout(error) ? unreachable(error, baseUrl, timeoutMs) : error;
  }
}

// Same rule as the API's ResourceIdPipe (src/common/resource-id.pipe.ts):
// 1 to 64 letters, digits, `_` and `-`. Keep the two in step.
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Can this be one of our ids? Server Actions use it to refuse a forged one with notFound(). */
export function isResourceId(id: unknown): id is string {
  return typeof id === 'string' && RESOURCE_ID_PATTERN.test(id);
}

// Every id that goes into an API path goes through here, so there is one place
// to get right. A Server Action takes whatever the browser posts, so the id is
// checked before it is used. One that can't be ours gets the answer the API
// would give, 404, and no request is made. encodeURIComponent changes nothing
// for an id that passes; it is there so that, if the rule is ever loosened, a
// `/` or `?` still can't leave its segment.
function segment(id: unknown): string {
  if (!isResourceId(id)) throw new ApiError(404, 'Not found');
  return encodeURIComponent(id);
}

function query(params: Record<string, string | undefined>): string {
  const entries = Object.entries(params).filter(
    (entry): entry is [string, string] => Boolean(entry[1]),
  );
  return entries.length ? `?${new URLSearchParams(entries)}` : '';
}

// The calls that take an id are `async` so a bad id is a rejected promise, like
// any other failed call, and `orNotFound(api.getEvent(id))` still catches it.
export const api = {
  getStats: (hours: number) => request<Stats>(`/v1/stats?hours=${hours}`),

  listEndpoints: (params: { cursor?: string } = {}) =>
    request<Page<Endpoint>>(
      `/v1/endpoints${query({ limit: '100', ...params })}`,
    ),
  getEndpoint: async (id: string) =>
    request<Endpoint>(`/v1/endpoints/${segment(id)}`),
  listEndpointDeliveries: async (
    id: string,
    params: { status?: DeliveryStatus; cursor?: string },
  ) =>
    request<Page<EndpointDelivery>>(
      `/v1/endpoints/${segment(id)}/deliveries${query({ limit: '50', ...params })}`,
    ),
  setEndpointEnabled: async (id: string, enabled: boolean) =>
    request<Endpoint>(`/v1/endpoints/${segment(id)}`, {
      method: 'PATCH',
      body: { enabled },
    }),
  // The two bodies are what was typed (lib/endpoint-form.ts): the API judges it.
  createEndpoint: (body: Record<string, unknown>) =>
    request<Endpoint>('/v1/endpoints', { method: 'POST', body }),
  updateEndpoint: async (id: string, body: Record<string, unknown>) =>
    request<Endpoint>(`/v1/endpoints/${segment(id)}`, {
      method: 'PATCH',
      body,
    }),
  deleteEndpoint: async (id: string) =>
    request<void>(`/v1/endpoints/${segment(id)}`, {
      method: 'DELETE',
      timeoutMs: DELETE_TIMEOUT_MS,
    }),
  // One batch of 500 events; go on with `nextCursor` (lib/replay-missed.ts).
  replayMissed: async (id: string, body: { since: string; cursor?: string }) =>
    request<{ replayed: number; nextCursor: string | null }>(
      `/v1/endpoints/${segment(id)}/replay`,
      { method: 'POST', body },
    ),
  sendTestEvent: async (id: string) =>
    request<EventDetail>(`/v1/endpoints/${segment(id)}/test`, {
      method: 'POST',
    }),
  getEndpointSecret: async (id: string) =>
    request<{ secret: string }>(`/v1/endpoints/${segment(id)}/secret`),
  rotateEndpointSecret: async (id: string) =>
    request<{ secret: string; previousSecretValidUntil: string }>(
      `/v1/endpoints/${segment(id)}/secret/rotate`,
      { method: 'POST' },
    ),

  listEvents: (params: { eventType?: string; cursor?: string }) =>
    request<Page<EventListItem>>(
      `/v1/events${query({ limit: '50', ...params })}`,
    ),
  getEvent: async (id: string) =>
    request<EventDetail>(`/v1/events/${segment(id)}`),
  listAttempts: async (id: string) =>
    request<{ data: Attempt[] }>(`/v1/events/${segment(id)}/attempts`),
  replayFailed: async (id: string) =>
    request<{ data: unknown[]; skippedDisabledEndpointIds: string[] }>(
      `/v1/events/${segment(id)}/replay`,
      { method: 'POST' },
    ),
  replayToEndpoint: async (id: string, endpointId: string) =>
    request<unknown>(
      `/v1/events/${segment(id)}/endpoints/${segment(endpointId)}/replay`,
      { method: 'POST' },
    ),
  retryNow: async (id: string, endpointId: string) =>
    request<DeliverySummary>(
      `/v1/events/${segment(id)}/endpoints/${segment(endpointId)}/retry`,
      { method: 'POST' },
    ),
};
