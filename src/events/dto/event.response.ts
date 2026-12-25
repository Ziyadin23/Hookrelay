import { ApiProperty } from '@nestjs/swagger';
import type { Prisma } from '../../generated/prisma/client.js';
import { AttemptOutcome } from '../../generated/prisma/enums.js';
import { DeliveryResponse } from './delivery.response.js';

export class EventResponse {
  id: string;
  /** @example order.paid */
  eventType: string;
  /**
   * The JSON object that was sent.
   *
   * @example { "orderId": 1001, "amount": 4999 }
   */
  @ApiProperty({ type: 'object', additionalProperties: true })
  payload: Prisma.JsonValue;
  /**
   * True only for the event that `POST /v1/endpoints/:id/test` makes.
   *
   * @example false
   */
  isTest: boolean;
  createdAt: Date;
}

/** How many of an event's deliveries are in each status. */
export class DeliveryCountsResponse {
  PENDING: number;
  SUCCEEDED: number;
  FAILED: number;
}

/** An event in the list, with a summary of its deliveries. */
export class ListedEventResponse extends EventResponse {
  deliveryCounts: DeliveryCountsResponse;
}

export class EventListResponse {
  data: ListedEventResponse[];
  /** Pass as `?cursor=` to get the next page; null when there are no more. */
  nextCursor: string | null;
}

export class EventWithDeliveriesResponse extends EventResponse {
  /** One for each endpoint the event went to, and one for each replay; oldest first. */
  deliveries: DeliveryResponse[];
}

export class ReplayFailedResponse {
  /** The new deliveries. */
  data: DeliveryResponse[];
  /** Endpoints whose delivery failed but that are disabled: they got nothing. */
  skippedDisabledEndpointIds: string[];
}

export class ReplayMissedResponse {
  /** How many new deliveries this call made. */
  replayed: number;
  /** Pass as `cursor` to go on; null when there are no more events. */
  nextCursor: string | null;
}

/** One HTTP request made for a delivery. */
export class AttemptResponse {
  id: string;
  deliveryId: string;
  endpointId: string;
  /** 1 for the first attempt. */
  attemptNumber: number;
  outcome: AttemptOutcome;
  /** null if there was no answer: a timeout or a network error. */
  statusCode: number | null;
  responseTimeMs: number;
  /** The first 1 KB of the answer. */
  responseBody: string | null;
  error: string | null;
  createdAt: Date;
}

export class AttemptListResponse {
  /** Oldest first. */
  data: AttemptResponse[];
}
