import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '../generated/prisma/client.js';
import {
  describeReport,
  encryptStoredSecrets,
} from './encrypt-stored-secrets.js';
import { SecretCipher } from './secret-cipher.js';

/**
 * Failures of the database itself, with a fake client. What the script does to
 * real rows is tested against Postgres in test/secrets-encrypt.e2e-spec.ts.
 */
describe('encryptStoredSecrets, when the database gets in the way', () => {
  const cipher = new SecretCipher(randomBytes(32).toString('base64'));
  const row = (id: string) => ({
    id,
    applicationId: 'app_1',
    secret: 'whsec_dGVzdA==',
    previousSecret: null,
    telegramBotToken: null,
  });

  /** One batch with these rows; `write` answers each UPDATE with a row count. */
  const fakePrisma = (ids: string[], write: (id: string) => number) => {
    let batches = 0;
    return {
      endpoint: {
        findMany: async () => (batches++ === 0 ? ids.map(row) : []),
        findUnique: async ({ where }: { where: { id: string } }) =>
          row(where.id),
      },
      // The tagged template's values: the new three, then the id, then the old.
      $executeRaw: async (_sql: unknown, ...values: unknown[]) =>
        write(values[3] as string),
    } as unknown as PrismaClient;
  };

  it('reports a row the database refuses, by id and SQLSTATE, and goes on', async () => {
    const refused = Object.assign(new Error(`would quote whsec_dGVzdA==`), {
      meta: { driverAdapterError: { cause: { originalCode: '55P03' } } },
    });
    const prisma = fakePrisma(['ep_1', 'ep_2'], (id) => {
      if (id === 'ep_1') throw refused;
      return 1;
    });

    const report = await encryptStoredSecrets(prisma, cipher);

    expect(report).toEqual({
      checked: 2,
      rewritten: 1,
      failed: [{ endpointId: 'ep_1', reason: 'database error 55P03' }],
    });
    expect(JSON.stringify(report)).not.toContain('whsec_');
  });

  it('gives up on a row that keeps changing, after a few reads', async () => {
    let writes = 0;
    const prisma = fakePrisma(['ep_1'], () => (writes++, 0));

    const report = await encryptStoredSecrets(prisma, cipher);

    expect(writes).toBe(5);
    expect(report.failed).toEqual([
      {
        endpointId: 'ep_1',
        reason: 'it kept changing; run the script again',
      },
    ]);
  });

  it('prints counts, and the id and reason of what failed', () => {
    expect(
      describeReport({
        checked: 3,
        rewritten: 2,
        failed: [{ endpointId: 'ep_1', reason: 'database error 55P03' }],
      }),
    ).toEqual([
      'Endpoints checked: 3, rewritten: 2, failed: 1.',
      'Failed: endpoint ep_1: database error 55P03',
    ]);
  });
});
