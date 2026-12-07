import {
  ArgumentsHost,
  Catch,
  ConflictException,
  ExceptionFilter,
  NotFoundException,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Prisma } from '../generated/prisma/client.js';

/**
 * Turns the two Prisma errors a client can legitimately cause into proper HTTP
 * responses instead of a 500. Everything else falls through to Nest's default.
 */
@Catch(Prisma.PrismaClientKnownRequestError)
export class PrismaExceptionFilter
  extends BaseExceptionFilter
  implements ExceptionFilter
{
  override catch(
    error: Prisma.PrismaClientKnownRequestError,
    host: ArgumentsHost,
  ) {
    switch (error.code) {
      case 'P2025': // record to update/delete not found
        return super.catch(new NotFoundException(), host);
      case 'P2002': // unique constraint violation
        return super.catch(new ConflictException('Already exists'), host);
      default:
        return super.catch(error, host);
    }
  }
}
