import { jest } from '@jest/globals';
import { ArgumentsHost, Logger } from '@nestjs/common';
import type { AbstractHttpAdapter } from '@nestjs/core';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaExceptionFilter } from './prisma-exception.filter.js';

// The errors below are what Prisma 7.10.1 with @prisma/adapter-pg really throws
// against Postgres 17 for input the database cannot store (captured with a
// probe test, `stack` left out). The shape that matters is
// `meta.driverAdapterError.cause.originalCode`, the SQLSTATE: Prisma's own
// `code` differs per kind of query and per kind of error (P2039 for a query,
// P2010 for a raw query, P2007 for a value the adapter has a kind of its own
// for), so it says nothing about what went wrong. See delivery/db-timeout.ts.

/** A PrismaClientKnownRequestError, as Prisma builds it from a failed query. */
function prismaError(
  message: string,
  code: string,
  meta: Record<string, unknown> | undefined,
) {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code,
    clientVersion: '7.10.1',
    meta,
  });
}

/** `meta.driverAdapterError`: the adapter's wrapper around the driver (pg) error. */
const driverAdapterError = (cause: Record<string, unknown>) => ({
  name: 'DriverAdapterError',
  cause,
});

/** The adapter's `cause` for a Postgres code it has no kind of its own for: `code` repeats the SQLSTATE. */
const postgresCause = (sqlState: string, message: string, detail?: string) => ({
  originalCode: sqlState,
  originalMessage: message,
  kind: 'postgres',
  code: sqlState,
  severity: 'ERROR',
  message,
  ...(detail ? { detail } : {}),
});

const jsonbNul = prismaError(
  'Database error. Code: `22P05`. Message: `unsupported Unicode escape sequence`',
  'P2039',
  {
    modelName: 'Event',
    driverAdapterError: driverAdapterError(
      postgresCause(
        '22P05',
        'unsupported Unicode escape sequence',
        '\\u0000 cannot be converted to text.',
      ),
    ),
  },
);

const textNul = prismaError(
  'Database error. Code: `22021`. Message: `invalid byte sequence for encoding "UTF8": 0x00`',
  'P2039',
  {
    modelName: 'Application',
    driverAdapterError: driverAdapterError(
      postgresCause('22021', 'invalid byte sequence for encoding "UTF8": 0x00'),
    ),
  },
);

/**
 * A lone surrogate in jsonb: Prisma's own code is P2007, and the adapter gives
 * the cause a kind of its own, so there is no `code` and no `severity`, but the
 * SQLSTATE is still in `originalCode`.
 */
const jsonbLoneSurrogate = prismaError(
  'Invalid input value: invalid input syntax for type json',
  'P2007',
  {
    modelName: 'Event',
    driverAdapterError: driverAdapterError({
      originalCode: '22P02',
      originalMessage: 'invalid input syntax for type json',
      kind: 'InvalidInputValue',
      message: 'invalid input syntax for type json',
    }),
  },
);

const rawQueryDataException = prismaError(
  'Raw query failed. Code: `22P05`. Message: `unsupported Unicode escape sequence`',
  'P2010',
  {
    driverAdapterError: driverAdapterError(
      postgresCause('22P05', 'unsupported Unicode escape sequence'),
    ),
  },
);

/**
 * What Prisma 7.10.1 with @prisma/adapter-pg throws when Postgres aborts a
 * statement as the victim of a deadlock (captured with a probe test against
 * Postgres 17, `stack` left out). A serialization failure (40001) comes out as
 * the same P2034 with the same kind, so only the SQLSTATE tells them apart.
 */
const deadlock = prismaError(
  'Transaction failed due to a write conflict or a deadlock. Please retry your transaction',
  'P2034',
  {
    modelName: 'Endpoint',
    driverAdapterError: driverAdapterError({
      originalCode: '40P01',
      originalMessage: 'deadlock detected',
      kind: 'TransactionWriteConflict',
    }),
  },
);

interface Answer {
  status: number;
  body: unknown;
}

/**
 * What the filter sends back for `error`, through a stand-in for the HTTP
 * adapter. The headers it sets on the response are added to `headers`.
 */
function answerTo(
  error: Prisma.PrismaClientKnownRequestError,
  headers: Record<string, string> = {},
): Answer {
  let answer: Answer | undefined;
  const adapter = {
    isHeadersSent: () => false,
    reply: (_response: unknown, body: unknown, status: number) => {
      answer = { status, body };
    },
    end: () => undefined,
  } as unknown as AbstractHttpAdapter;
  const response = {
    setHeader: (name: string, value: string) => {
      headers[name] = value;
    },
  };
  const host = {
    getArgByIndex: () => response,
    switchToHttp: () => ({ getResponse: () => response }),
  } as unknown as ArgumentsHost;

  new PrismaExceptionFilter(adapter).catch(error, host);

  if (!answer) throw new Error('the filter sent no answer');
  return answer;
}

describe('PrismaExceptionFilter', () => {
  const warn = jest.spyOn(Logger.prototype, 'warn');
  const logError = jest.spyOn(Logger.prototype, 'error');

  beforeEach(() => {
    // Nest logs the errors it turns into a 500, and the filter logs what it maps to a 400.
    warn.mockReset().mockImplementation(() => undefined);
    logError.mockReset().mockImplementation(() => undefined);
  });
  afterAll(() => {
    warn.mockRestore();
    logError.mockRestore();
  });

  describe('as before', () => {
    it('answers 404 for a record to update or delete that is not there (P2025)', () => {
      const answer = answerTo(prismaError('not found', 'P2025', undefined));
      expect(answer.status).toBe(404);
    });

    it('answers 409 for a unique constraint violation (P2002)', () => {
      const answer = answerTo(
        prismaError('unique', 'P2002', {
          driverAdapterError: driverAdapterError({
            originalCode: '23505',
            kind: 'UniqueConstraintViolation',
          }),
        }),
      );
      expect(answer).toEqual({
        status: 409,
        body: {
          statusCode: 409,
          error: 'Conflict',
          message: 'Already exists',
        },
      });
    });
  });

  describe('a Postgres data exception (SQLSTATE class 22)', () => {
    it.each([
      ['a NUL in jsonb (22P05, P2039)', jsonbNul],
      ['a NUL in text (22021, P2039)', textNul],
      ['an unpaired surrogate in jsonb (22P02, P2007)', jsonbLoneSurrogate],
      ['a NUL in a raw query (22P05, P2010)', rawQueryDataException],
      [
        'a value out of range (22003)',
        prismaError('out of range', 'P2020', {
          driverAdapterError: driverAdapterError({
            originalCode: '22003',
            kind: 'ValueOutOfRange',
          }),
        }),
      ],
      [
        'a string too long (22001)',
        prismaError('too long', 'P2000', {
          driverAdapterError: driverAdapterError({
            originalCode: '22001',
            kind: 'LengthMismatch',
          }),
        }),
      ],
    ])('answers 400, not 500, for %s', (_label, error) => {
      expect(answerTo(error)).toEqual({
        status: 400,
        body: {
          statusCode: 400,
          error: 'Bad Request',
          message: 'The request contains a value that cannot be stored',
        },
      });
    });

    it('decides by the SQLSTATE, whatever Prisma code carries it', () => {
      for (const code of [
        'P2039',
        'P2010',
        'P2007',
        'P2020',
        'P2000',
        'P2034',
      ]) {
        const error = prismaError('x', code, {
          driverAdapterError: driverAdapterError({ originalCode: '22P05' }),
        });
        expect(answerTo(error).status).toBe(400);
      }
    });

    it('does not repeat what the database said', () => {
      for (const error of [jsonbNul, textNul, jsonbLoneSurrogate]) {
        const sent = JSON.stringify(answerTo(error).body);
        expect(sent).not.toMatch(/unicode|utf8|json|Event|Application|P20/i);
      }
    });

    it('logs it, since a validation rule must have missed it', () => {
      answerTo(jsonbLoneSurrogate);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        { sqlState: '22P02', prismaCode: 'P2007' },
        expect.stringContaining('validation'),
      );
    });
  });

  describe('a deadlock (SQLSTATE 40P01)', () => {
    it('answers 503 with a Retry-After of one second, not 500', () => {
      const headers: Record<string, string> = {};

      const answer = answerTo(deadlock, headers);

      expect(answer).toEqual({
        status: 503,
        body: {
          statusCode: 503,
          error: 'Service Unavailable',
          message:
            'The request conflicted with another one and was not completed; try it again',
        },
      });
      // Whole seconds, and the least there is: the other transaction is short.
      expect(headers).toEqual({ 'Retry-After': '1' });
    });

    it('decides by the SQLSTATE, whatever Prisma code carries it', () => {
      for (const code of ['P2034', 'P2010', 'P2039']) {
        const error = prismaError('x', code, {
          driverAdapterError: driverAdapterError({ originalCode: '40P01' }),
        });
        expect(answerTo(error).status).toBe(503);
      }
    });

    it('does not repeat what the database said', () => {
      const sent = JSON.stringify(answerTo(deadlock).body);
      expect(sent).not.toMatch(/deadlock|write conflict|Endpoint|P20/i);
    });

    it('logs it: a deadlock that gets past a retry is worth a look', () => {
      answerTo(deadlock);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        { prismaCode: 'P2034' },
        expect.stringContaining('deadlock'),
      );
    });
  });

  describe('everything else stays a 500', () => {
    const internalServerError = {
      status: 500,
      body: { statusCode: 500, message: 'Internal server error' },
    };

    it.each([
      [
        'a foreign key violation (23503)',
        prismaError('fk', 'P2003', {
          driverAdapterError: driverAdapterError({
            originalCode: '23503',
            kind: 'ForeignKeyConstraintViolation',
          }),
        }),
      ],
      [
        'a serialization failure (40001), which Prisma reports like a deadlock',
        prismaError('serialization', 'P2034', {
          driverAdapterError: driverAdapterError({
            originalCode: '40001',
            kind: 'TransactionWriteConflict',
          }),
        }),
      ],
      [
        'a lock timeout (55P03)',
        prismaError('lock', 'P2039', {
          driverAdapterError: driverAdapterError(
            postgresCause('55P03', 'canceling statement due to lock timeout'),
          ),
        }),
      ],
      [
        'a statement timeout (57014)',
        prismaError('timeout', 'P2010', {
          driverAdapterError: driverAdapterError(
            postgresCause('57014', 'canceling statement'),
          ),
        }),
      ],
      [
        "Prisma's own transaction timeout (P2028), with no database error behind it",
        prismaError('expired', 'P2028', { operation: 'commit', timeout: 100 }),
      ],
      ['an error with no meta at all', prismaError('boom', 'P2024', undefined)],
      [
        'a SQLSTATE that only contains 22',
        prismaError('x', 'P2039', {
          driverAdapterError: driverAdapterError({ originalCode: '42P22' }),
        }),
      ],
      [
        'a SQLSTATE that is a number',
        prismaError('x', 'P2039', {
          driverAdapterError: driverAdapterError({ originalCode: 22021 }),
        }),
      ],
      [
        'a message that merely mentions a data exception',
        prismaError('Database error. Code: `22021`', 'P2039', {
          driverAdapterError: driverAdapterError({ originalCode: '40001' }),
        }),
      ],
    ])('for %s', (_label, error) => {
      expect(answerTo(error)).toEqual(internalServerError);
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
