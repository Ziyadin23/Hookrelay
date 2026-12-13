/**
 * SQLSTATE codes Postgres raises when it cancels a statement because of a time
 * limit:
 *  - 55P03 lock_not_available: `lock_timeout` ran out while waiting for a lock.
 *  - 57014 query_canceled: `statement_timeout` ran out. (A manual
 *    `pg_cancel_backend` raises it too; treating that like a timeout is harmless.)
 */
const DB_TIMEOUT_SQLSTATES: ReadonlySet<string> = new Set(['55P03', '57014']);

/** The part of a Prisma error this file reads (see `isDbTimeoutError`). */
interface DriverErrorShape {
  meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } };
}

/**
 * Whether `error` is Postgres cancelling a statement because of `lock_timeout`
 * or `statement_timeout`.
 *
 * With Prisma 7 and @prisma/adapter-pg such an error is a
 * PrismaClientKnownRequestError whose own `code` depends on the query (P2010
 * for `$queryRaw`, P2039 for `deleteMany`), so that code says nothing. The
 * SQLSTATE is always at `meta.driverAdapterError.cause.originalCode`: the
 * adapter sets it for every Postgres error, while its `cause.code` is only
 * filled in for errors it has no kind of its own for. Prisma's client-side
 * transaction timeout (P2028) has no `driverAdapterError`, so it is not
 * matched: Prisma gave up waiting, Postgres cancelled nothing.
 *
 * There is a structured field, so the message is not parsed, which would break
 * on a change of wording. And it only reads properties instead of using
 * `instanceof`: errors can come from another realm (e.g. inside Jest's sandbox).
 */
export function isDbTimeoutError(error: unknown): boolean {
  const sqlState = (error as DriverErrorShape | null | undefined)?.meta
    ?.driverAdapterError?.cause?.originalCode;
  return typeof sqlState === 'string' && DB_TIMEOUT_SQLSTATES.has(sqlState);
}
