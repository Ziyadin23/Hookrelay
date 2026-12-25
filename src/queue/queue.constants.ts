/** One job = one delivery attempt. */
export const DELIVERY_QUEUE = 'deliveries';
/** The 30s reconciler. Keep slow housekeeping off this queue (see RETENTION_QUEUE). */
export const MAINTENANCE_QUEUE = 'maintenance';
/**
 * The hourly retention purge. It has its own queue (and so its own worker) because a
 * long purge would otherwise hold the maintenance worker and delay the reconciler.
 */
export const RETENTION_QUEUE = 'retention';

/**
 * The slot a job reserved in its endpoint's rate limit when it had to wait for
 * one. The job already holds the token, so when `until` comes it sends without
 * taking another. The slot was spaced out at one rate, so it is only worth
 * something while the endpoint still has that rate (see sendWithinLimits).
 */
export interface RateLimitReservation {
  /** The endpoint's `rateLimitPerSecond` when the slot was reserved. */
  rate: number;
  /** When the slot comes (epoch ms). */
  until: number;
}

export interface DeliveryJobData {
  deliveryId: string;
  attemptNumber: number;
  /** Set once the job has waited for a slot in its endpoint's rate limit. */
  rateLimitReservation?: RateLimitReservation;
  /**
   * How many times the request was sent but Postgres refused the record of it.
   * The job waits after each, for longer each time (see recordRetryDelayMs).
   */
  recordFailures?: number;
  /**
   * How many times the job found that the endpoint's secret can't be decrypted.
   * It waits after each, for longer each time.
   */
  decryptFailures?: number;
}

/**
 * Deterministic job ID: BullMQ ignores a job whose ID already exists in the
 * queue, so enqueuing the same attempt twice (e.g. API + reconciler) is harmless.
 */
export function deliveryJobId({ deliveryId, attemptNumber }: DeliveryJobData) {
  return `${deliveryId}_${attemptNumber}`;
}
