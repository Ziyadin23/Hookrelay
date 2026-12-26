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
