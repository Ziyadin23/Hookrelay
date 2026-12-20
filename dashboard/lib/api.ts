import 'server-only'; // build fails if this module (and the API key) reaches the browser

import type {
  Attempt,
  DeliveryStatus,
  Endpoint,
  EndpointDelivery,
  EventDetail,
  EventListItem,
  Page,
} from './types';

export class ApiError extends Error {
  readonly status: number;

  // Not `readonly status` in the parameters: Node, which runs the tests,
  // can't strip that TypeScript shorthand.
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function config() {
  const baseUrl = process.env.HOOKRELAY_API_URL;
  const apiKey = process.env.HOOKRELAY_API_KEY;
  if (!baseUrl || !apiKey) {
    throw new ApiError(
      0,
      'Set HOOKRELAY_API_URL and HOOKRELAY_API_KEY (see dashboard/.env.example).',
    );
  }
  return { baseUrl: baseUrl.replace(/\/$/, ''), apiKey };
}

async function request<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const { baseUrl, apiKey } = config();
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
    });
  } catch {
    throw new ApiError(0, `Can't reach the Hookrelay API at ${baseUrl}.`);
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      message?: string | string[];
    } | null;
    const message = Array.isArray(body?.message)
      ? body.message.join('; ')
      : (body?.message ?? response.statusText);
    throw new ApiError(response.status, message);
  }
  return (await response.json()) as T;
}

function query(params: Record<string, string | undefined>): string {
  const entries = Object.entries(params).filter(
    (entry): entry is [string, string] => Boolean(entry[1]),
  );
  return entries.length ? `?${new URLSearchParams(entries)}` : '';
}

export const api = {
  listEndpoints: (params: { cursor?: string } = {}) =>
    request<Page<Endpoint>>(
      `/v1/endpoints${query({ limit: '100', ...params })}`,
    ),
  getEndpoint: (id: string) => request<Endpoint>(`/v1/endpoints/${id}`),
  listEndpointDeliveries: (
    id: string,
    params: { status?: DeliveryStatus; cursor?: string },
  ) =>
    request<Page<EndpointDelivery>>(
      `/v1/endpoints/${id}/deliveries${query({ limit: '50', ...params })}`,
    ),
  setEndpointEnabled: (id: string, enabled: boolean) =>
    request<Endpoint>(`/v1/endpoints/${id}`, {
      method: 'PATCH',
      body: { enabled },
    }),

  listEvents: (params: { eventType?: string; cursor?: string }) =>
    request<Page<EventListItem>>(
      `/v1/events${query({ limit: '50', ...params })}`,
    ),
  getEvent: (id: string) => request<EventDetail>(`/v1/events/${id}`),
  listAttempts: (id: string) =>
    request<{ data: Attempt[] }>(`/v1/events/${id}/attempts`),
  replayFailed: (id: string) =>
    request<{ data: unknown[]; skippedDisabledEndpointIds: string[] }>(
      `/v1/events/${id}/replay`,
      { method: 'POST' },
    ),
  replayToEndpoint: (id: string, endpointId: string) =>
    request<unknown>(`/v1/events/${id}/endpoints/${endpointId}/replay`, {
      method: 'POST',
    }),
};
