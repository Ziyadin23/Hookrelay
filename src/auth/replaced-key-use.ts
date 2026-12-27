import type { PrismaService } from '../prisma/prisma.service.js';

/** The time a replaced key was used is written at most this often. */
const INTERVAL_MS = 60_000;

/**
 * Writes down that an application's replaced key was used, so that its owner can
 * see whether anything still sends with it. Resolves with the number of rows
 * written, 0 or 1.
 *
 * `lastUsedAt` is the time the caller has just read: while it is less than a
 * minute old, nothing is sent. Requests that come together all read the same old
 * time, so the statement checks again. And it never waits: SKIP LOCKED passes
 * over a row that somebody else holds (another such write, a rotation, a
 * rename), so no write queues for the row with a database connection in hand.
 * The next request with the old key tries again.
 */
export async function recordReplacedKeyUse(
  prisma: PrismaService,
  applicationId: string,
  keyHash: string,
  lastUsedAt: Date | null,
  now = new Date(),
): Promise<number> {
  const aMinuteAgo = new Date(now.getTime() - INTERVAL_MS);
  if (lastUsedAt && lastUsedAt > aMinuteAgo) return 0;
  // Raw SQL, not Prisma's update, so that `updated_at` stays: nobody has changed
  // the application. The key hash in the condition keeps the time off a key that
  // was replaced in the meantime.
  return prisma.$executeRaw`
    UPDATE applications SET previous_key_last_used_at = ${now}
    WHERE id = (
      SELECT id FROM applications
      WHERE id = ${applicationId}
        AND previous_api_key_hash = ${keyHash}
        AND (previous_key_last_used_at IS NULL
             OR previous_key_last_used_at < ${aMinuteAgo})
      FOR NO KEY UPDATE SKIP LOCKED
    )`;
}
