import { Prisma } from '../generated/prisma/client.js';

/** True for a unique-constraint violation (Prisma code P2002). */
export function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

/**
 * True for a foreign-key violation (P2003) on the named constraint, e.g.
 * `deliveries_event_id_fkey`. With the pg driver adapter Prisma puts the
 * constraint name at `meta.driverAdapterError.cause.constraint.index`; matching
 * on it tells "the event is gone" apart from "the endpoint is gone".
 */
export function isForeignKeyViolation(
  error: unknown,
  constraint: string,
): boolean {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== 'P2003'
  ) {
    return false;
  }
  const cause = (
    error.meta?.driverAdapterError as
      { cause?: { constraint?: { index?: string } } } | undefined
  )?.cause;
  return cause?.constraint?.index === constraint;
}

/** The part of a Prisma error that `postgresSqlState` reads. */
interface DriverErrorShape {
  meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } };
}

/**
 * The SQLSTATE of the Postgres error behind a Prisma error (`22P05`), or
 * undefined if there is none: an error Prisma raises itself, like its
 * client-side transaction timeout (P2028), has no database error behind it.
 *
 * With Prisma 7 and @prisma/adapter-pg the SQLSTATE is always at
 * `meta.driverAdapterError.cause.originalCode`, whatever Prisma calls the
 * error: P2039 for a query, P2010 for a raw query, P2007 for a value the
 * adapter has a kind of its own for (an unpaired surrogate in jsonb). So
 * Prisma's own code says nothing; see delivery/db-timeout.ts, which reads it
 * the same way. Only properties are read, no `instanceof`, since an error can
 * come from another realm (inside Jest's sandbox, say).
 */
export function postgresSqlState(error: unknown): string | undefined {
  const sqlState = (error as DriverErrorShape | null | undefined)?.meta
    ?.driverAdapterError?.cause?.originalCode;
  return typeof sqlState === 'string' ? sqlState : undefined;
}

/**
 * True for a Postgres "data exception" (SQLSTATE class 22): the database
 * refused a value it was given, e.g. a NUL in text (22021) or jsonb (22P05),
 * an unpaired surrogate in jsonb (22P02), a number out of range (22003) or a
 * string too long (22001). Input is the cause, not the server.
 */
export function isDataException(error: unknown): boolean {
  const sqlState = postgresSqlState(error);
  return sqlState !== undefined && /^22[0-9A-Z]{3}$/.test(sqlState);
}

/**
 * True when Postgres aborted the transaction as the victim of a deadlock
 * (SQLSTATE 40P01): two transactions each waited for a lock the other held, and
 * Postgres rolled one of them back, as a whole, to let the other go on. Running
 * it again from the start is safe, and usually works, because the other
 * transaction has finished by then.
 *
 * Prisma gives a deadlock the same code and kind as a serialization failure
 * (P2034, `TransactionWriteConflict`; the SQLSTATE of that one is 40001), so
 * only the SQLSTATE tells the two apart.
 */
export function isDeadlock(error: unknown): boolean {
  return postgresSqlState(error) === '40P01';
}
