import type { Redis } from 'ioredis';

/**
 * How many commands the client is holding back until it has a connection.
 * Private in ioredis's types, but it is what an outage test needs to check:
 * a parked command sits in memory and is sent late, as a burst.
 */
export function offlineQueueLength(redis: Redis): number {
  return (redis as unknown as { offlineQueue: { length: number } }).offlineQueue
    .length;
}
