/**
 * The work behind `npm run secrets:encrypt` (ADR 0011): every stored secret and
 * bot token that is not encrypted with the current key is rewritten so it is.
 * That covers rows from before encryption, and finishes a key rotation. Safe to
 * run again, and while the service runs.
 */
import { postgresSqlState } from '../common/prisma-errors.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { SecretDecryptionError } from './secret-box.js';
import type { SecretCipher } from './secret-cipher.js';

export interface EncryptReport {
  /** Endpoints looked at. */
  checked: number;
  /** Endpoints with at least one value rewritten. */
  rewritten: number;
  /** Endpoints that still hold a value this run could not convert. */
  failed: { endpointId: string; reason: string }[];
}

/** How often one endpoint is written before giving up on it. */
const MAX_TRIES = 5;

const columns = {
  id: true,
  applicationId: true,
  secret: true,
  previousSecret: true,
  telegramBotToken: true,
} as const;

interface Row {
  id: string;
  applicationId: string;
  secret: string;
  previousSecret: string | null;
  telegramBotToken: string | null;
}

export async function encryptStoredSecrets(
  prisma: PrismaClient,
  cipher: SecretCipher,
  { batchSize = 100 } = {},
): Promise<EncryptReport> {
  const report: EncryptReport = { checked: 0, rewritten: 0, failed: [] };
  let lastId = '';
  for (;;) {
    // Keyset batches: each starts after the last ID of the one before.
    const rows = await prisma.endpoint.findMany({
      where: { id: { gt: lastId } },
      orderBy: { id: 'asc' },
      take: batchSize,
      select: columns,
    });
    if (rows.length === 0) return report;

    for (const row of rows) {
      // One endpoint's failure is noted, and the rest are still converted.
      const { rewritten, failure } = await encryptEndpoint(
        prisma,
        cipher,
        row,
      ).catch((error: unknown) => ({
        rewritten: false,
        // Never the error message: a database error can quote what it was given.
        failure: `database error ${postgresSqlState(error) ?? '(no SQLSTATE)'}`,
      }));
      report.checked++;
      if (rewritten) report.rewritten++;
      if (failure) report.failed.push({ endpointId: row.id, reason: failure });
    }
    lastId = rows[rows.length - 1].id;
  }
}

/** What the command prints: counts, then an ID and a reason for each failure. */
export function describeReport(report: EncryptReport): string[] {
  const { checked, rewritten, failed } = report;
  return [
    `Endpoints checked: ${checked}, rewritten: ${rewritten}, failed: ${failed.length}.`,
    ...failed.map(
      ({ endpointId, reason }) => `Failed: endpoint ${endpointId}: ${reason}`,
    ),
  ];
}

async function encryptEndpoint(
  prisma: PrismaClient,
  cipher: SecretCipher,
  row: Row,
): Promise<{ rewritten: boolean; failure?: string }> {
  for (let tries = 1; tries <= MAX_TRIES; tries++) {
    const { next, unreadable } = withCurrentKey(cipher, row);
    const failure = unreadable
      ? 'a value cannot be decrypted with the configured keys'
      : undefined;
    if (
      next.secret === row.secret &&
      next.previousSecret === row.previousSecret &&
      next.telegramBotToken === row.telegramBotToken
    ) {
      return { rewritten: false, failure };
    }

    // A compare-and-swap: nothing is written if a rotation or a PATCH has
    // changed one of the three since they were read. Raw SQL, so that Prisma
    // does not set updated_at: encrypting changes nothing the endpoint's owner
    // can see.
    const written = await prisma.$executeRaw`
      UPDATE endpoints
      SET secret = ${next.secret},
          previous_secret = ${next.previousSecret},
          telegram_bot_token = ${next.telegramBotToken}
      WHERE id = ${row.id}
        AND secret = ${row.secret}
        AND previous_secret IS NOT DISTINCT FROM ${row.previousSecret}
        AND telegram_bot_token IS NOT DISTINCT FROM ${row.telegramBotToken}`;
    if (written === 1) return { rewritten: true, failure };

    const changed = await prisma.endpoint.findUnique({
      where: { id: row.id },
      select: columns,
    });
    if (!changed) return { rewritten: false }; // deleted: nothing left to do
    row = changed;
  }
  return {
    rewritten: false,
    failure: 'it kept changing; run the script again',
  };
}

/**
 * The row's values encrypted with the current key. One that already uses it is
 * left alone (a new IV would change it for nothing), and so is one that can't
 * be read, which sets `unreadable`.
 */
function withCurrentKey(cipher: SecretCipher, row: Row) {
  let unreadable = false;
  const convert = (value: string) => {
    if (cipher.usesCurrentKey(value, row.applicationId)) return value;
    try {
      const plain = cipher.decrypt(value, row.applicationId);
      return cipher.encrypt(plain, row.applicationId);
    } catch (error) {
      if (!(error instanceof SecretDecryptionError)) throw error;
      unreadable = true;
      return value;
    }
  };
  const next = {
    secret: convert(row.secret),
    previousSecret:
      row.previousSecret === null ? null : convert(row.previousSecret),
    telegramBotToken:
      row.telegramBotToken === null ? null : convert(row.telegramBotToken),
  };
  return { next, unreadable };
}
