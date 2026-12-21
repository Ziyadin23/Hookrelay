import { Prisma } from '../generated/prisma/client.js';
import { isDeadlock } from './prisma-errors.js';

/** A PrismaClientKnownRequestError, built like Prisma 7 with @prisma/adapter-pg builds one. */
function prismaError(
  code: string,
  meta: Record<string, unknown> | undefined,
  message = 'x',
) {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code,
    clientVersion: '7.10.1',
    meta,
  });
}

/** `meta` with the adapter's wrapper around the pg error, which holds the SQLSTATE. */
const withCause = (cause: Record<string, unknown>) => ({
  driverAdapterError: { name: 'DriverAdapterError', cause },
});

describe('isDeadlock', () => {
  // What Prisma 7.10.1 really throws when Postgres aborts a DELETE as a
  // deadlock victim (captured against Postgres 17, `stack` left out).
  const deadlock = prismaError(
    'P2034',
    {
      modelName: 'Endpoint',
      ...withCause({
        originalCode: '40P01',
        originalMessage: 'deadlock detected',
        kind: 'TransactionWriteConflict',
      }),
    },
    'Transaction failed due to a write conflict or a deadlock. Please retry your transaction',
  );

  it('is true for the error Prisma throws when Postgres aborts a statement as a deadlock victim', () => {
    expect(isDeadlock(deadlock)).toBe(true);
  });

  it('decides by the SQLSTATE, whatever Prisma code carries it', () => {
    for (const code of ['P2034', 'P2010', 'P2039', 'P2028']) {
      const error = prismaError(code, withCause({ originalCode: '40P01' }));
      expect(isDeadlock(error)).toBe(true);
    }
  });

  it('is false for a serialization failure, which Prisma reports exactly like a deadlock', () => {
    // Same P2034, same kind: only the SQLSTATE (40001, not 40P01) differs.
    const serializationFailure = prismaError(
      'P2034',
      withCause({
        originalCode: '40001',
        originalMessage: 'could not serialize access',
        kind: 'TransactionWriteConflict',
      }),
    );
    expect(isDeadlock(serializationFailure)).toBe(false);
  });

  it.each([
    [
      'a lock timeout (55P03)',
      prismaError('P2039', withCause({ originalCode: '55P03' })),
    ],
    [
      'a unique violation (23505)',
      prismaError('P2002', withCause({ originalCode: '23505' })),
    ],
    [
      "Prisma's own transaction timeout (P2028), with no database error behind it",
      prismaError('P2028', { operation: 'commit', timeout: 100 }),
    ],
    ['a Prisma error with no meta', prismaError('P2034', undefined)],
    [
      'a SQLSTATE that is not a string',
      prismaError('P2034', withCause({ originalCode: 40 })),
    ],
    [
      'a message that merely says "deadlock detected"',
      prismaError(
        'P2034',
        withCause({ originalCode: '40001' }),
        'deadlock detected',
      ),
    ],
    ['a plain Error', new Error('deadlock detected')],
    ['null', null],
    ['undefined', undefined],
    ['a string', '40P01'],
  ])('is false for %s', (_label, error) => {
    expect(isDeadlock(error)).toBe(false);
  });
});
