import { isDbTimeoutError } from './db-timeout.js';

// The fixtures below are the errors Prisma 7.10.1 with @prisma/adapter-pg 7.10.1
// really throws out of `prisma.$transaction(...)` against Postgres 17 (captured
// with a probe test, `stack` left out). Only the fields that matter are kept.

/** A PrismaClientKnownRequestError, as Prisma builds it from a failed query. */
function prismaError(
  message: string,
  code: string,
  meta: Record<string, unknown>,
) {
  return Object.assign(new Error(message), {
    name: 'PrismaClientKnownRequestError',
    code,
    meta,
    clientVersion: '7.10.1',
  });
}

/** `meta.driverAdapterError`: the adapter's wrapper around the driver (pg) error. */
const driverAdapterError = (cause: Record<string, unknown>) => ({
  name: 'DriverAdapterError',
  cause,
});

/**
 * The adapter's `cause` for a Postgres error code it has no specific kind for:
 * `originalCode` is the SQLSTATE, and `code` repeats it only for such codes.
 */
const postgresCause = (sqlState: string, message: string) => ({
  originalCode: sqlState,
  originalMessage: message,
  kind: 'postgres',
  code: sqlState,
  severity: 'ERROR',
  message,
});

const LOCK_TIMEOUT = 'canceling statement due to lock timeout';
const STATEMENT_TIMEOUT = 'canceling statement due to statement timeout';

describe('isDbTimeoutError', () => {
  it.each([
    [
      'lock_timeout in a $queryRaw',
      prismaError(
        `Raw query failed. Code: \`55P03\`. Message: \`${LOCK_TIMEOUT}\``,
        'P2010',
        {
          driverAdapterError: driverAdapterError(
            postgresCause('55P03', LOCK_TIMEOUT),
          ),
        },
      ),
    ],
    [
      'lock_timeout in a deleteMany',
      prismaError(
        `Database error. Code: \`55P03\`. Message: \`${LOCK_TIMEOUT}\``,
        'P2039',
        {
          modelName: 'Event',
          driverAdapterError: driverAdapterError(
            postgresCause('55P03', LOCK_TIMEOUT),
          ),
        },
      ),
    ],
    [
      'statement_timeout in a $queryRaw',
      prismaError(
        `Raw query failed. Code: \`57014\`. Message: \`${STATEMENT_TIMEOUT}\``,
        'P2010',
        {
          driverAdapterError: driverAdapterError(
            postgresCause('57014', STATEMENT_TIMEOUT),
          ),
        },
      ),
    ],
    [
      'statement_timeout in a deleteMany',
      prismaError(
        `Database error. Code: \`57014\`. Message: \`${STATEMENT_TIMEOUT}\``,
        'P2039',
        {
          modelName: 'Event',
          driverAdapterError: driverAdapterError(
            postgresCause('57014', STATEMENT_TIMEOUT),
          ),
        },
      ),
    ],
  ])('is true for %s', (_name, error) => {
    expect(isDbTimeoutError(error)).toBe(true);
  });

  it('reads the SQLSTATE from originalCode, which the adapter sets for every Postgres error', () => {
    // An adapter that mapped 55P03 to a kind of its own (as it does for e.g. 23503)
    // would drop `code`, but `originalCode` stays.
    const error = prismaError('lock timeout', 'P2034', {
      driverAdapterError: driverAdapterError({
        originalCode: '55P03',
        originalMessage: LOCK_TIMEOUT,
        kind: 'SomeKindOfItsOwn',
      }),
    });
    expect(isDbTimeoutError(error)).toBe(true);
  });

  it.each([
    [
      'a foreign key violation (P2003)',
      prismaError(
        'Foreign key constraint violated on the constraint: `deliveries_event_id_fkey`',
        'P2003',
        {
          modelName: 'Delivery',
          driverAdapterError: driverAdapterError({
            originalCode: '23503',
            originalMessage:
              'insert or update on table "deliveries" violates foreign key constraint "deliveries_event_id_fkey"',
            kind: 'ForeignKeyConstraintViolation',
            constraint: { index: 'deliveries_event_id_fkey' },
          }),
        },
      ),
    ],
    [
      'another failed raw query (P2010, a syntax error)',
      prismaError(
        'Raw query failed. Code: `42601`. Message: `syntax error at or near "SELEKT"`',
        'P2010',
        {
          driverAdapterError: driverAdapterError(
            postgresCause('42601', 'syntax error at or near "SELEKT"'),
          ),
        },
      ),
    ],
    [
      "Prisma's own client-side transaction timeout (P2028), which is not Postgres cancelling anything",
      prismaError(
        'Transaction API error: A commit cannot be executed on an expired transaction. The timeout for this transaction was 100 ms, however 502 ms passed since the start of the transaction.',
        'P2028',
        { operation: 'commit', timeout: 100, timeTaken: 502 },
      ),
    ],
  ])('is false for %s', (_name, error) => {
    expect(isDbTimeoutError(error)).toBe(false);
  });

  it('does not go by the message, only by the SQLSTATE', () => {
    expect(isDbTimeoutError(new Error(STATEMENT_TIMEOUT))).toBe(false);
    expect(
      isDbTimeoutError(
        prismaError(STATEMENT_TIMEOUT, 'P2010', {
          driverAdapterError: driverAdapterError({
            originalCode: '42601',
            originalMessage: STATEMENT_TIMEOUT,
            kind: 'postgres',
            code: '42601',
          }),
        }),
      ),
    ).toBe(false);
  });

  it.each([[undefined], [null], ['57014'], [57014], [{}], [new Error('boom')]])(
    'is false for %p, which has no driver error at all',
    (error) => {
      expect(isDbTimeoutError(error)).toBe(false);
    },
  );
});
