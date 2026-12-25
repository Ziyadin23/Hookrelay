import { DeliveryStatus } from '../../generated/prisma/enums.js';

/** One event on its way to one endpoint: what every list of deliveries says about it. */
export class DeliveryStateResponse {
  id: string;
  /** PENDING: not finished. SUCCEEDED: the receiver answered 2xx. FAILED: given up (a dead letter). */
  status: DeliveryStatus;
  /** Attempts made so far. */
  attemptCount: number;
  /** When the next attempt is due; null once the delivery has finished. */
  nextAttemptAt: Date | null;
  /** Why the last attempt failed, or why the delivery was given up; null if neither. */
  lastError: string | null;
  /** Made by a replay. */
  isReplay: boolean;
  completedAt: Date | null;
  createdAt: Date;
}

/** A delivery as an event shows it. */
export class DeliveryResponse extends DeliveryStateResponse {
  endpointId: string;
}
