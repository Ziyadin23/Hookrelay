import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { ApiTooManyRequestsResponse } from '@nestjs/swagger';
import { ErrorResponse } from '../common/error.response.js';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../auth/authenticated-request.js';
import { IngestRateLimiter } from './ingest-rate-limiter.js';

/** Retry-After is whole seconds: rounded up, and never 0, which would mean "retry now". */
export function retryAfterSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/** The guard's 429 in the OpenAPI document, for every route that uses it. */
export const ApiIngestRateLimitResponse = () =>
  ApiTooManyRequestsResponse({
    type: ErrorResponse,
    description:
      'Rate limit exceeded: this application sent more than INGEST_RATE_LIMIT_PER_SECOND events in a second',
    headers: {
      'Retry-After': {
        description: 'Whole seconds to wait before sending again',
        schema: { type: 'integer', minimum: 1 },
      },
    },
  });

/**
 * Answers 429 with a Retry-After header when the authenticated application has
 * used up its tokens (see IngestRateLimiter). Put it after ApiKeyGuard: the
 * limit belongs to the application, so a request with a bad key is refused
 * with 401 and counts against nobody.
 *
 * Every request that gets here takes a token, including a repeat with the same
 * Idempotency-Key (it still costs an auth lookup and a read) and one that
 * validation rejects afterwards (guards run before pipes). That keeps the limit
 * simple, and a client that retries in a loop is exactly what it is for.
 */
@Injectable()
export class IngestRateLimitGuard implements CanActivate {
  constructor(private readonly limiter: IngestRateLimiter) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const { application } = http.getRequest<AuthenticatedRequest>();

    const retryAfterMs = await this.limiter.tryTake(application.id);
    if (retryAfterMs === 0) return true;

    const seconds = retryAfterSeconds(retryAfterMs);
    http.getResponse<Response>().setHeader('Retry-After', String(seconds));
    throw new HttpException(
      HttpException.createBody(
        `Rate limit exceeded: too many events from this application. Retry in ${seconds}s.`,
        'Too Many Requests',
        HttpStatus.TOO_MANY_REQUESTS,
      ),
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
