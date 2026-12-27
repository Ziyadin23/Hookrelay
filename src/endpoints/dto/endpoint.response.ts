import { DeliveryStateResponse } from '../../events/dto/delivery.response.js';
import { EndpointType } from '../../generated/prisma/enums.js';

/** Where events are delivered. The signing secret is not part of it. */
export class EndpointResponse {
  id: string;
  type: EndpointType;
  /** HTTP endpoints only. */
  url: string | null;
  /** TELEGRAM endpoints only. The bot token is never returned. */
  telegramChatId: string | null;
  description: string | null;
  /** The event types it receives; an empty list means all of them except `hookrelay.endpoint.disabled`. */
  eventTypes: string[];
  enabled: boolean;
  /** Why it was disabled: by you, or after failures or a 410 Gone. */
  disabledReason: string | null;
  disabledAt: Date | null;
  /** Deliveries given up in a row; a success resets it. */
  consecutiveFailures: number;
  /** The most requests per second sent to it; null means no limit. */
  rateLimitPerSecond: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export class CreatedEndpointResponse extends EndpointResponse {
  /**
   * The signing secret. `GET /v1/endpoints/:id/secret` returns it too.
   *
   * @example "whsec_<base64 of 24 random bytes>"
   */
  secret: string;
}

export class EndpointListResponse {
  data: EndpointResponse[];
  /** Pass as `?cursor=` to get the next page; null when there are no more. */
  nextCursor: string | null;
}

export class EndpointSecretResponse {
  /**
   * The signing secret.
   *
   * @example "whsec_<base64 of 24 random bytes>"
   */
  secret: string;
}

export class RotatedSecretResponse extends EndpointSecretResponse {
  /** Until then, webhooks are signed with the old secret as well. */
  previousSecretValidUntil: Date;
}

/** A delivery as its endpoint's list shows it. */
export class EndpointDeliveryResponse extends DeliveryStateResponse {
  eventId: string;
  eventType: string;
  /** A later delivery of this event to this endpoint exists: a replay. */
  hasNewerDelivery: boolean;
}

export class EndpointDeliveryListResponse {
  data: EndpointDeliveryResponse[];
  /** Pass as `?cursor=` to get the next page; null when there are no more. */
  nextCursor: string | null;
}
