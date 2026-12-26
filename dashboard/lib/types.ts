/** Shapes returned by the Hookrelay API (only the fields the dashboard uses). */

export type DeliveryStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';
export type AttemptOutcome =
  'SUCCESS' | 'RETRYABLE_FAILURE' | 'PERMANENT_FAILURE';

export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

export interface Endpoint {
  id: string;
  type: 'HTTP' | 'TELEGRAM';
  url: string | null;
  telegramChatId: string | null;
  description: string | null;
  eventTypes: string[];
  enabled: boolean;
  disabledReason: string | null;
  disabledAt: string | null;
  consecutiveFailures: number;
  rateLimitPerSecond: number | null;
  createdAt: string;
}

export interface EventSummary {
  id: string;
  eventType: string;
  payload: unknown;
  /** Made by “Send test event”, for one endpoint. */
  isTest: boolean;
  createdAt: string;
}

export interface EventListItem extends EventSummary {
  deliveryCounts: Record<DeliveryStatus, number>;
}

export interface DeliverySummary {
  id: string;
  endpointId: string;
  status: DeliveryStatus;
  attemptCount: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  isReplay: boolean;
  completedAt: string | null;
  createdAt: string;
}

export interface EventDetail extends EventSummary {
  deliveries: DeliverySummary[];
}

export interface Attempt {
  id: string;
  deliveryId: string;
  endpointId: string;
  attemptNumber: number;
  outcome: AttemptOutcome;
  statusCode: number | null;
  responseTimeMs: number;
  responseBody: string | null;
  error: string | null;
  createdAt: string;
}

export interface EndpointDelivery extends Omit<DeliverySummary, 'endpointId'> {
  eventId: string;
  eventType: string;
  /** This event was delivered to this endpoint again since (on any page). */
  hasNewerDelivery: boolean;
}

/** `GET /v1/stats`: deliveries created in the last `?hours=`, and what needs attention. */
export interface StatsCounts {
  succeeded: number;
  failed: number;
  /** Waiting for the first attempt or for a retry. */
  pending: number;
  /** The part of `pending` that has failed at least once. */
  retrying: number;
}

export interface StatsBucket extends StatsCounts {
  start: string;
}

export interface FailingEndpoint {
  id: string;
  type: Endpoint['type'];
  url: string | null;
  telegramChatId: string | null;
  description: string | null;
  enabled: boolean;
  disabledReason: string | null;
  disabledAt: string | null;
  /** Failed deliveries that nothing delivered or retried since. */
  deadLetters: number;
  retrying: number;
  lastError: string | null;
  lastFailedAt: string | null;
}

export interface Stats {
  from: string;
  to: string;
  totals: StatsCounts;
  latencyMs: { p50: number; p95: number } | null;
  /** The oldest delivery that was never tried, however old; null if none. */
  waitingSince: string | null;
  bucketMinutes: number;
  /** Oldest first, the empty ones included. */
  buckets: StatsBucket[];
  /** At most 10, the ones that need a person first. */
  failingEndpoints: FailingEndpoint[];
  failingEndpointCount: number;
  needsAttentionCount: number;
}
