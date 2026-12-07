/** One job = one delivery attempt. */
export const DELIVERY_QUEUE = 'deliveries';
/** Housekeeping jobs, e.g. the reconciler. */
export const MAINTENANCE_QUEUE = 'maintenance';

export interface DeliveryJobData {
  deliveryId: string;
  attemptNumber: number;
}

/**
 * Deterministic job ID: BullMQ ignores a job whose ID already exists in the
 * queue, so enqueuing the same attempt twice (e.g. API + reconciler) is harmless.
 */
export function deliveryJobId({ deliveryId, attemptNumber }: DeliveryJobData) {
  return `${deliveryId}_${attemptNumber}`;
}
