import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ConflictException,
  ExceptionFilter,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Prisma } from '../generated/prisma/client.js';
import { isDataException, postgresSqlState } from './prisma-errors.js';

/**
 * Turns the Prisma errors a client can legitimately cause into proper HTTP
 * responses instead of a 500: a record that is not there (404), a duplicate
 * (409), and a value Postgres refuses to store (400). Everything else falls
 * through to Nest's default.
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
    return super.catch(error, host);
  }
}
