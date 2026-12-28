import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import { EnvironmentVariables } from '../config/env.validation.js';
import { REDIS } from '../redis/redis.module.js';

/**
 * Token bucket for the routes that create an event (POST /v1/events and the
 * test event), one per application, run inside Redis as one Lua script. It
 * refills like the delivery bucket (see token-bucket.ts): it holds up to `rate`
 * tokens (one second's worth, so bursts are capped) and refills continuously at
 * `rate` tokens per second, by Redis's own clock.
 *
 * What differs is that this bucket never goes into debt. A delivery job can
 * wait for a reserved slot, so the delivery bucket hands them out in line. An
 * HTTP request can't wait: it is answered now. So with a token the request
 * takes it and goes ahead, and without one it is refused, takes nothing, and is
 * told how many ms until one exists. A refusal doesn't even write: a client
 * hammering an empty bucket can't push its own next token further away (and a
 * flood of refusals costs Redis only reads), and the bucket is full again a
 * second after the flood stops.
 *
 * The one thing a refusal does write is a stamp in the future. A backwards step
 * of Redis's clock leaves one, and with nothing written the bucket would not
 * refill until the clock caught up: every request refused, for as long as the
 * step. So that stamp is set back to now, and nothing else is written. The stamp
 * only ever moves earlier, so the key's expiry (2 s after the stamp, when it was
 * written) is still long enough and needs no renewal. Rewriting the stamp on
 * every refusal would not do: it would have to store the refill since the old
 * stamp too, or it would throw that refill away and a client that keeps asking
 * would never see a token, and it would have to renew the expiry as well.
 *
 * `rate` is at least 1 (0 never gets here), so the bucket can hold a whole token.
 */
const TAKE_INGEST_TOKEN = `
local rate = tonumber(ARGV[1])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(bucket[1]) or rate
local ts = tonumber(bucket[2]) or now
if ts > now then
  -- The clock stepped backwards: the stamp is in the future. Set it back to
  -- now, and write it even if this request is refused, or the bucket would not
  -- refill for as long as the step. Only the stamp: no time is counted for the
  -- step, so the tokens stay as they were.
  ts = now
  redis.call('HSET', KEYS[1], 'ts', tostring(now))
end
tokens = math.min(rate, tokens + (now - ts) * rate / 1000)
if tokens < 1 then
  return math.ceil((1 - tokens) * 1000 / rate)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens - 1), 'ts', tostring(now))
-- Longer than the second an empty bucket needs to refill: a key that has
-- expired would be full anyway, so idle applications leave nothing behind.
redis.call('PEXPIRE', KEYS[1], 2000)
return 0
`;

/**
 * How long a request waits for Redis before it is let through, in ms. A
 * provider, so that a test against a real Redis can give it longer: a busy
 * machine can take more than this to answer, and the request the test expects to
 * be refused is then let through.
 */
export const INGEST_LIMITER_DEADLINE_MS = 'INGEST_LIMITER_DEADLINE_MS';
export const DEFAULT_INGEST_LIMITER_DEADLINE_MS = 100;
/** During an outage every request fails the same way; once per interval is enough. */
const WARN_EVERY_MS = 10_000;

@Injectable()
export class IngestRateLimiter {
  private readonly logger = new Logger(IngestRateLimiter.name);
  private readonly ratePerSecond: number;
  private lastWarnAt = -Infinity;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    config: ConfigService<EnvironmentVariables, true>,
    @Inject(INGEST_LIMITER_DEADLINE_MS) private readonly deadlineMs: number,
  ) {
    this.ratePerSecond = config.get('INGEST_RATE_LIMIT_PER_SECOND', {
      infer: true,
    });
  }

  /**
   * Takes a token for this application if it has one. Returns 0 when it did
   * (the request may go ahead), otherwise the ms until a token exists (nothing
   * was taken).
   *
   * Fails open: if Redis errors, or has not answered within the deadline, the
   * request goes ahead (returns 0). Postgres is the source of truth and the API
   * accepts events without Redis (ADR 0001); a limiter must not undo that.
   *
   * While Redis is disconnected the API's client rejects the command at once
   * (see RedisModule), so nothing waits in an offline queue. Against a Redis
   * that is connected but silent, the abandoned command stays in the client
   * until the connection drops or Redis answers.
   */
  async tryTake(applicationId: string): Promise<number> {
    if (this.ratePerSecond === 0) return 0;

    let timer: NodeJS.Timeout | undefined;
    try {
      const answer = this.redis.eval(
        TAKE_INGEST_TOKEN,
        1,
        `hookrelay:ingest:${applicationId}`,
        String(this.ratePerSecond),
      );
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`no answer within ${this.deadlineMs}ms`)),
          this.deadlineMs,
        );
      });
      return Number(await Promise.race([answer, deadline]));
    } catch (error) {
      this.warnUnavailable(error);
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }

  private warnUnavailable(error: unknown): void {
    const now = Date.now();
    if (now - this.lastWarnAt < WARN_EVERY_MS) return;
    this.lastWarnAt = now;
    this.logger.warn(
      { error: String(error) },
      'ingest rate limiter unavailable; accepting events without a limit',
    );
  }
}
