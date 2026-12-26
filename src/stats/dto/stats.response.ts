import { EndpointType } from '../../generated/prisma/enums.js';

/** Deliveries counted by where they are now. */
export class StatsCountsResponse {
  succeeded: number;
  /** Given up: the retries ran out, a permanent error, or its endpoint was disabled. */
  failed: number;
  /** Not finished: waiting for the first attempt or for a retry. */
  pending: number;
  /**
   * The part of `pending` that has failed at least once. During an outage this
   * grows hours before anything counts as `failed`.
   */
  retrying: number;
}

export class StatsBucketResponse extends StatsCountsResponse {
  /** Holds the deliveries created from here up to the next bucket's start. */
  start: Date;
}

/** Milliseconds from a delivery's creation to its success, retries included. */
export class LatencyResponse {
  /** Half of the successful deliveries took no longer than this. */
  p50: number;
  /** 95 of 100 took no longer than this. */
  p95: number;
}

/** An endpoint with dead letters or retries, or one that Hookrelay disabled. */
export class FailingEndpointResponse {
  id: string;
  type: EndpointType;
  /** HTTP endpoints only. */
  url: string | null;
  /** TELEGRAM endpoints only. The bot token is never returned. */
  telegramChatId: string | null;
  description: string | null;
  enabled: boolean;
  /** Why it was disabled; null while it is enabled. */
  disabledReason: string | null;
  disabledAt: Date | null;
  /**
   * Failed deliveries of the window that nobody has dealt with: no later
   * delivery of the same event to this endpoint exists (a replay, say).
   */
  deadLetters: number;
  /** Waiting deliveries of the window that have failed at least once. */
  retrying: number;
  /**
   * What the newest of those deliveries got at its last attempt, e.g.
   * "HTTP 503". A delivery that was given up unsent doesn't count; null if none
   * of them was ever sent.
   */
  lastError: string | null;
  /** When that attempt was made. */
  lastFailedAt: Date | null;
}

export class StatsResponse {
  /** The start of the first bucket: a round UTC time, `hours` or a little more ago. */
  from: Date;
  to: Date;
  /** The sum of the buckets. */
  totals: StatsCountsResponse;
  /** Null when nothing succeeded. */
  latencyMs: LatencyResponse | null;
  /**
   * When the oldest delivery without any attempt was created, however long ago;
   * null when there is none. If that is long ago, the worker is probably not
   * running, or a rate limit is too low.
   */
  waitingSince: Date | null;
  /** The length of each bucket: 5 minutes to 6 hours, by `hours`. */
  bucketMinutes: number;
  /** Oldest first, the empty ones included. */
  buckets: StatsBucketResponse[];
  /** At most 10: first those that need a person, then those only being retried. */
  failingEndpoints: FailingEndpointResponse[];
  /** How many there are, not only how many are listed. */
  failingEndpointCount: number;
  /**
   * How many of them need a person: they have dead letters, or Hookrelay
   * disabled them. Retries alone need nobody yet.
   */
  needsAttentionCount: number;
}
