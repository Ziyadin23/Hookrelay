import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { REDIS } from '../redis/redis.module.js';

/**
 * Takes a slot for one attempt, if the endpoint has one free. Runs inside Redis
 * as one Lua script.
 *
 * The slots of an endpoint are a sorted set of LEASES: the member is a unique
 * token, the score is the moment the lease expires. A slot is taken by adding a
 * lease and given back by removing it. Why not a plain counter (INCR when a send
 * starts, DECR when it ends)? A worker that crashes in between never DECRs, and
 * the endpoint loses a slot for good. A lease expires by itself, so a crash costs
 * a slot only until the lease runs out.
 *
 * Steps, which is why they must run as one script (two workers must not both see
 * "one slot left" and both take it):
 * 1. Drop the leases that have expired. They no longer hold a slot.
 * 2. If as many leases remain as the limit allows, refuse and change nothing else.
 * 3. Otherwise add a lease that expires `leaseMs` from now.
 *
 * The key lives until the longest lease has expired, so an endpoint that went
 * idle leaves nothing behind. (The longest, not the newest one added: a shorter
 * lease added later must not make the key vanish and free a longer lease's slot.)
 *
 * Why Redis's own clock (TIME): workers on different machines may disagree about
 * the time, and a lease is only as good as everyone agreeing when it ends.
 *
 * Returns 1 if the lease was added, 0 if the endpoint is full.
 */
const ACQUIRE = `
local limit = tonumber(ARGV[1])
local leaseMs = tonumber(ARGV[2])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= limit then
  return 0
end
redis.call('ZADD', KEYS[1], now + leaseMs, ARGV[3])
local longest = redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')
redis.call('PEXPIREAT', KEYS[1], longest[2])
return 1
`;

const keyOf = (endpointId: string) => `hookrelay:inflight:${endpointId}`;

/**
 * Bounds how many attempts to one endpoint are in flight at once, across every
 * worker process. Without it, a receiver that accepts connections and never
 * answers holds a worker slot for the whole delivery timeout on every attempt,
 * and a burst of events for it fills all slots and makes other endpoints wait.
 *
 * It only counts: what to do with a refused job (put it back in the queue, use
 * no attempt) is the caller's business. See DeliveryAttemptService.
 */
@Injectable()
export class EndpointConcurrencyLimiter {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /**
   * Takes a slot for `endpointId` if fewer than `limit` leases are alive.
   * Returns the lease (give it to `release`), or null if the endpoint is full:
   * nothing was taken then.
   *
   * `leaseMs` is how long the slot stays taken if it is never released. It must
   * outlast the send (the delivery timeout, plus a margin), or a slow send's
   * slot would be handed to someone else while it is still in use.
   *
   * `limit` is read on every call, so changing the setting takes effect at once.
   */
  async tryAcquire(
    endpointId: string,
    limit: number,
    leaseMs: number,
  ): Promise<string | null> {
    const lease = randomUUID();
    const granted = await this.redis.eval(
      ACQUIRE,
      1,
      keyOf(endpointId),
      String(limit),
      String(leaseMs),
      lease,
    );
    return Number(granted) === 1 ? lease : null;
  }

  /**
   * Gives the slot back. A lease that is unknown, or already expired and
   * cleaned away, is ignored: it holds no slot, and (as every lease is its own
   * token) it can't free anyone else's. One command, so already atomic.
   */
  async release(endpointId: string, lease: string): Promise<void> {
    await this.redis.zrem(keyOf(endpointId), lease);
  }
}
