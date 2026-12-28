import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ConflictException,
  ExceptionFilter,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Response } from 'express';
import { Prisma } from '../generated/prisma/client.js';
import {
  isDataException,
  isDeadlock,
  postgresSqlState,
} from './prisma-errors.js';

/**
 * Retry-After for a deadlock, in whole seconds: the least there is. The other
 * transaction of a deadlock is a short write, and it has finished by the time
 * the caller's request is back.
 */
const DEADLOCK_RETRY_AFTER_SECONDS = 1;

/**
 * Turns the Prisma errors a client can legitimately cause into proper HTTP
 * responses instead of a 500: a record that is not there (404), a duplicate
 * (409), and a value Postgres refuses to store (400). A request that Postgres
 * aborted as a deadlock victim is answered 503 with a Retry-After: asking again
 * is safe. Everything else falls through to Nest's default.
 */
@Catch(Prisma.PrismaClientKnownRequestError)
export class PrismaExceptionFilter
  extends BaseExceptionFilter
  implements ExceptionFilter
{
  private readonly logger = new Logger(PrismaExceptionFilter.name);

  override catch(
    error: Prisma.PrismaClientKnownRequestError,
    host: ArgumentsHost,
  ) {
    switch (error.code) {
      case 'P2025': // record to update/delete not found
        return super.catch(new NotFoundException(), host);
      case 'P2002': // unique constraint violation
        return super.catch(new ConflictException('Already exists'), host);
    }
    // The safety net: validation should have caught the value first. If it
    // did not, the input is still to blame, and a 500 would make a producer
    // retry the same request for ever. Said in the log, so the gap gets closed.
    if (isDataException(error)) {
      this.logger.warn(
        { sqlState: postgresSqlState(error), prismaCode: error.code },
        'Postgres refused a value from the request; a validation rule is missing',
      );
      return super.catch(
        new BadRequestException(
          'The request contains a value that cannot be stored',
        ),
        host,
      );
    }
    // The safety net for a deadlock that gets past the lock order of the
    // deletes (or any other route that takes locks in opposite orders).
    // Postgres rolled back the transaction that lost, so asking again is safe.
    // The message says "not completed", not "not applied": a delete commits its
    // history in batches, and replaces an application's key, before it gets
    // that far (#185). 503 + Retry-After is HTTP's "try again shortly", which
    // clients and proxies know how to act on; a 500 only says that something
    // broke, and a 409 would read as "your request is wrong".
    if (isDeadlock(error)) {
      this.logger.warn(
        { prismaCode: error.code },
        'Postgres aborted a request as the victim of a deadlock; answering 503',
      );
      host
        .switchToHttp()
        .getResponse<Response>()
        .setHeader('Retry-After', String(DEADLOCK_RETRY_AFTER_SECONDS));
      return super.catch(
        new ServiceUnavailableException(
          'The request conflicted with another one and was not completed; try it again',
        ),
        host,
      );
    }
    return super.catch(error, host);
  }
}
