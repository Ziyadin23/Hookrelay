/**
 * What an endpoint or an application has piled up, deleted in batches before
 * the row itself.
 *
 * In one transaction a long history takes longer than the 5 s Prisma gives it,
 * and nothing is deleted (#185). Each batch here is one statement, so Postgres
 * commits it at once: no transaction is long, however long the history, and a
 * delete that is cut off keeps what it has done.
 *
 * SKIP LOCKED passes over the rows that somebody else holds: another delete of
 * the same thing (the two share the work) or a worker that is recording an
 * attempt (never waited for here). The caller's last transaction takes them.
 *
 * `= ANY (ARRAY(...))` makes Postgres run the SELECT once, before it deletes.
 * With `IN (SELECT ... LIMIT)` some plans run it again for every row, and then
 * one statement can delete far more than a batch.
 */
import { PrismaService } from '../prisma/prisma.service.js';

/** Rows one statement deletes: well under a second each. */
export const DELETE_BATCH_SIZE = 5_000;

/**
 * The deliveries of one endpoint, with their attempts.
 *
 * One endpoint at a time, also for a whole application: Postgres then finds the
 * rows through the index. Asked for several endpoints at once, it may read the
 * whole table for every batch, other tenants' rows included.
 */
export async function deleteDeliveries(
  prisma: PrismaService,
  batchSize: number,
  applicationId: string,
  endpointId: string,
): Promise<void> {
  await inBatches(
    batchSize,
    () => prisma.$executeRaw`
      DELETE FROM deliveries WHERE id = ANY (ARRAY(
        SELECT id FROM deliveries
        WHERE endpoint_id IN (
          SELECT id FROM endpoints
          WHERE id = ${endpointId} AND application_id = ${applicationId})
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED))`,
  );
}

/**
 * The application's events. Call it after deleteDeliveries for each of its
 * endpoints: an event takes its deliveries with it, and the few that were passed
 * over there are waited for.
 */
export async function deleteEvents(
  prisma: PrismaService,
  batchSize: number,
  applicationId: string,
): Promise<void> {
  await inBatches(
    batchSize,
    () => prisma.$executeRaw`
      DELETE FROM events WHERE id = ANY (ARRAY(
        SELECT id FROM events WHERE application_id = ${applicationId}
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED))`,
  );
}

/**
 * A batch that isn't full was the last one. Waiting for an empty one instead
 * could go on for ever, with events still coming in.
 */
async function inBatches(
  batchSize: number,
  deleteBatch: () => Promise<number>,
): Promise<void> {
  let deleted: number;
  do {
    deleted = await deleteBatch();
  } while (deleted === batchSize);
}
