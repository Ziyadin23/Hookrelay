/** The minimum an event needs to be turned into a request body. */
export interface EnvelopeSource {
  id: string;
  eventType: string;
  payload: unknown;
  createdAt: Date;
}

/**
 * The JSON body we POST to receivers. Standard Webhooks recommends this shape:
 * the receiver learns the event type without a custom header, and `timestamp` is
 * when the event happened (not when this attempt was sent, which is the
 * webhook-timestamp header).
 */
export function buildRequestBody(event: EnvelopeSource): string {
  return JSON.stringify({
    id: event.id,
    type: event.eventType,
    timestamp: event.createdAt.toISOString(),
    data: event.payload,
  });
}
