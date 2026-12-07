import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { REDIS } from '../redis/redis.module.js';

/**
 * Token bucket, run inside Redis as one Lua script.
 *
 * - The bucket holds up to `rate` tokens (one second's worth, so bursts are
 *   capped) and refills continuously at `rate` tokens per second.
 * - Each send takes a token. No token -> the script returns how many ms until
 *   one is available.
 *
 * Why Lua: the script runs atomically, so two workers can't both read
 * "1 token left" and both take it. Why Redis's own clock (TIME): workers on
 * different machines may disagree about the time; Redis is one clock for all.
 */
const TAKE_TOKEN = `
local rate = tonumber(ARGV[1])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(bucket[1]) or rate
local ts = tonumber(bucket[2]) or now
tokens = math.min(rate, tokens + (now - ts) * rate / 1000)
local wait = 0
if tokens >= 1 then
  tokens = tokens - 1
else
  wait = math.ceil((1 - tokens) * 1000 / rate)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], 2000 + math.ceil(1000 / rate))
return wait
`;

@Injectable()
export class TokenBucket {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /** Takes a token for `key`. Returns 0 if allowed, else ms to wait before trying again. */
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
