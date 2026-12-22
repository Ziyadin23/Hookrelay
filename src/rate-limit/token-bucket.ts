import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { REDIS } from '../redis/redis.module.js';

/**
 * Token bucket, run inside Redis as one Lua script.
 *
 * - The bucket holds up to `rate` tokens (one second's worth, so bursts are
 *   capped) and refills continuously at `rate` tokens per second.
 * - Each send takes a token. If none is left, the caller RESERVES the next
 *   one: the bucket goes into debt (negative tokens) and the script returns
 *   how many ms until that reserved token exists. The caller waits that long
 *   and then sends, without taking another token.
 *
 * Why reserve instead of "come back when a token is free": with a backlog of
 * N jobs, all N would be told the same short wait, wake together, and only
 * one would win each round, so the work grows with N. Reserving hands out
 * slots in line (1/rate, 2/rate, 3/rate ... seconds from now), so each job
 * wakes up once, roughly in arrival order.
 *
 * Why Lua: the script runs atomically, so two workers can't both read
 * "1 token left" and both take it. Why Redis's own clock (TIME): workers on
 * different machines may disagree about the time; Redis is one clock for all.
 *
 * Even that clock can step backwards (a time sync, a restored VM), which leaves
 * the stored timestamp in the future. The refill then counts as zero, not as
 * negative: a negative one would put the bucket into debt for the whole step,
 * and every job for the endpoint would wait that long. The timestamp is
 * rewritten with the current time on every take (not kept as the later of the
 * two, which would stay in the future and stop the refill), so the bucket
 * refills as usual from the next take on. (The ingest bucket doesn't write when
 * it refuses, so it has to set a stamp in the future back to now itself.)
 */
const TAKE_TOKEN = `
local rate = tonumber(ARGV[1])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(bucket[1]) or rate
local ts = tonumber(bucket[2]) or now
-- max(0, ...): after a clock step backwards, the wait must not turn into hours
tokens = math.min(rate, tokens + math.max(0, now - ts) * rate / 1000)
tokens = tokens - 1 -- always take; below 0 means reserved in advance
local wait = 0
if tokens < 0 then
  wait = math.ceil(-tokens * 1000 / rate)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
-- Keep the key until the debt is repaid, then a little longer.
redis.call('PEXPIRE', KEYS[1], 2000 + wait + math.ceil(1000 / rate))
return wait
`;

@Injectable()
export class TokenBucket {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /**
   * Takes (or reserves) a token for `key`. Returns 0 to send now, otherwise
   * the ms to wait before sending. The token is already yours: don't call
   * again after waiting.
   */
  async take(key: string, ratePerSecond: number): Promise<number> {
    const wait = await this.redis.eval(
      TAKE_TOKEN,
      1,
      `hookrelay:ratelimit:${key}`,
      String(ratePerSecond),
    );
    return Number(wait);
  }
}
