import { plainToInstance, Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsUrl,
  IsString,
  Matches,
  Max,
  Min,
  MinLength,
  validateSync,
  ValidateBy,
} from 'class-validator';
import { parseEncryptionKey } from '../crypto/secret-box.js';

export enum NodeEnv {
  Development = 'development',
  Test = 'test',
  Production = 'production',
}

export const LOG_LEVELS = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
] as const;

/**
 * 32 bytes written as standard base64. The message never includes the value:
 * a mistyped key is still most of a key.
 */
const IsEncryptionKey = () =>
  ValidateBy(
    {
      name: 'isEncryptionKey',
      validator: {
        validate: (value: unknown) =>
          typeof value === 'string' && parseEncryptionKey(value) !== null,
      },
    },
    {
      message:
        '$property must be 32 random bytes in base64 (the .env.example placeholder is not a key). ' +
        `Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`,
    },
  );

/**
 * Every environment variable the app reads, with its rules.
 * Validated once at boot: a bad value crashes startup with a clear message
 * instead of failing later in the middle of a request.
 */
export class EnvironmentVariables {
  @IsEnum(NodeEnv)
  NODE_ENV: NodeEnv = NodeEnv.Development;

  @Type(() => Number) // env values are always strings
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT: number = 3000;

  @Matches(/^postgres(ql)?:\/\//, {
    message: 'DATABASE_URL must be a postgresql:// URL',
  })
  DATABASE_URL: string;

  @Matches(/^rediss?:\/\//, { message: 'REDIS_URL must be a redis:// URL' })
  REDIS_URL: string;

  /**
   * The key for /v1/applications. `.env.example` ships a placeholder that starts
   * with "change-me" and is long enough to pass the length check, so a forgotten
   * edit would run with an admin key anyone can read in the repository. The
   * placeholder rule only judges strings: a missing key is already reported by
   * the two rules above it, and isn't "the placeholder".
   */
  @IsString()
  @MinLength(32, { message: 'ADMIN_API_KEY must be at least 32 characters' })
  @ValidateBy(
    {
      name: 'isNotPlaceholder',
      validator: {
        validate: (value: unknown) =>
          typeof value !== 'string' || !/^change-me/i.test(value),
      },
    },
    {
      message:
        'ADMIN_API_KEY must not start with "change-me": that is the placeholder from .env.example, and everyone can read it. ' +
        `Generate a real key with: node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`,
    },
  )
  ADMIN_API_KEY: string;

  /**
   * Encrypts endpoint secrets and Telegram bot tokens before they are stored
   * (ADR 0011). Every API and worker process needs the same one, and there is no
   * way back from losing it. Required: nothing falls back to storing plain text.
   */
  @IsEncryptionKey()
  SECRETS_ENCRYPTION_KEY: string;

  /**
   * The key that was used before SECRETS_ENCRYPTION_KEY, to read values it
   * encrypted until `npm run secrets:encrypt` has rewritten them. Never used to
   * encrypt. A blank value means there is none.
   */
  @Transform(({ value }) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  )
  @IsOptional()
  @IsEncryptionKey()
  SECRETS_ENCRYPTION_KEY_PREVIOUS?: string;

  /** How long the worker waits for a receiver before giving up on an attempt. */
  @Type(() => Number)
  @IsInt()
  @Min(100)
  @Max(60_000)
  DELIVERY_TIMEOUT_MS: number = 10_000;

  /**
   * The most database connections one API or worker process holds open. 0 (the
   * default) is automatic: 10 for the API (pg's default), and for the worker
   * WORKER_CONCURRENCY (at least 10), since each running job needs a connection
   * to read and to record. Postgres has to hold them all: see "Database
   * connections" in docs/running.md for the max_connections budget.
   */
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(500)
  DATABASE_POOL_SIZE: number = 0;

  /** How many deliveries one worker process sends at the same time. */
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  WORKER_CONCURRENCY: number = 10;

  /**
   * The most attempts in flight to one endpoint at once, counted across every
   * worker process. A job that finds its endpoint at the limit is put back in
   * the queue without using an attempt, so one slow or hung receiver can't hold
   * every worker slot and make other endpoints wait. The default is half of one
   * default worker. Keep it below WORKER_CONCURRENCY x the number of workers,
   * or a single endpoint can still take them all. At least 1: a blank value is
   * read as 0 and rejected.
   */
  @Type(() => Number)
  @IsInt()
  @Min(1)
  ENDPOINT_MAX_CONCURRENCY: number = 5;

  /**
   * Delays after attempts 1, 2, ... (full jitter is applied to each).
   * The default gives 7 attempts. Its waits add up to at most about 17.5 hours,
   * and about half that on average (ADR 0004). A receiver's Retry-After is
   * waited on top.
   */
  @Matches(/^\s*\d+(ms|s|m|h)\s*(,\s*\d+(ms|s|m|h)\s*)*$/, {
    message:
      'RETRY_SCHEDULE must be comma-separated durations, e.g. 5s,5m,30m,2h',
  })
  RETRY_SCHEDULE: string = '5s,5m,30m,2h,5h,10h';

  /** Disable an endpoint after this many failed deliveries in a row. */
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  ENDPOINT_DISABLE_THRESHOLD: number = 5;

  /** Events (with their deliveries and attempts) older than this are deleted. */
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(3650)
  EVENT_RETENTION_DAYS: number = 30;

  /**
   * Allow endpoint URLs that resolve to private, loopback or link-local addresses.
   * Needed for local development (http://localhost:4000); keep it false in
   * production so API users can't make Hookrelay call internal services.
   */
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  ALLOW_PRIVATE_URLS: boolean = false;

  /** Telegram Bot API base URL. Overridable so tests can use a local fake. */
  @IsUrl({ require_tld: false, require_protocol: true })
  TELEGRAM_API_URL: string = 'https://api.telegram.org';

  /**
   * The most events per second one application may send (POST /v1/events, and
   * the route that sends a test event). It is also the burst size: an idle
   * application can send that many at once.
   * Over it the API answers 429 with a Retry-After header. 0 turns the limit
   * off, so a blank value is rejected instead of being read as 0: a templating
   * slip must not silently switch the protection off.
   */
  @Transform(({ value }) =>
    typeof value === 'string' && value.trim() === '' ? NaN : Number(value),
  )
  @IsInt()
  @Min(0)
  INGEST_RATE_LIMIT_PER_SECOND: number = 100;

  /**
   * The most endpoints one application may have. Every event is fanned out to
   * all of them in one transaction, which Prisma ends after 5 s: at 1,000
   * endpoints an event took 0.4 s, at 12,000 3.7 s, and at 25,000 the event
   * failed with a 500 and stored nothing. 1,000 leaves more than ten times
   * the headroom. Over it, creating an endpoint answers 409; existing
   * endpoints are kept. At least 1: a blank value is read as 0 and rejected.
   */
  @Type(() => Number)
  @IsInt()
  @Min(1)
  MAX_ENDPOINTS_PER_APPLICATION: number = 1000;

  @IsIn(LOG_LEVELS)
  LOG_LEVEL: (typeof LOG_LEVELS)[number] = 'info';
}

export function validateEnv(
  raw: Record<string, unknown>,
): EnvironmentVariables {
  const env = plainToInstance(EnvironmentVariables, raw);
  const errors = validateSync(env);
  if (errors.length > 0) {
    const details = errors
      .map(
        (e) =>
          `  - ${e.property}: ${Object.values(e.constraints ?? {}).join('; ')}`,
      )
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return env;
}
