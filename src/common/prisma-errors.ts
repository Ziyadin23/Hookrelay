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
