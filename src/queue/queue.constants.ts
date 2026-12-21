/** One job = one delivery attempt. */
export const DELIVERY_QUEUE = 'deliveries';
/** The 30s reconciler. Keep slow housekeeping off this queue (see RETENTION_QUEUE). */
export const MAINTENANCE_QUEUE = 'maintenance';
/**
 * The hourly retention purge. It has its own queue (and so its own worker) because a
 * long purge would otherwise hold the maintenance worker and delay the reconciler.
 */
export const RETENTION_QUEUE = 'retention';

export interface DeliveryJobData {
  deliveryId: string;
  attemptNumber: number;
  /**
   * Set when the job was delayed by the endpoint's rate limit. It already
   * holds a reserved token, so it sends without taking another.
   */
  rateLimitReserved?: boolean;
  /**
   * How many times the request was sent but Postgres refused the record of it.
   * The job waits after each, for longer each time (see recordRetryDelayMs).
   */
  recordFailures?: number;
}

/**
 * Deterministic job ID: BullMQ ignores a job whose ID already exists in the
 * queue, so enqueuing the same attempt twice (e.g. API + reconciler) is harmless.
 */
export function deliveryJobId({ deliveryId, attemptNumber }: DeliveryJobData) {
  return `${deliveryId}_${attemptNumber}`;
}
