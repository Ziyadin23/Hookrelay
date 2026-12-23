import { randomBytes } from 'node:crypto';
import { encryptStoredSecrets } from '../src/crypto/encrypt-stored-secrets.js';
import { SecretCipher } from '../src/crypto/secret-cipher.js';
import { generateEndpointSecret } from '../src/signing/secret.js';
import { holdTransaction, waitForBlockedQuery } from './helpers/pg-locks.js';
import {
  createApplication,
  createTestApp,
  resetDatabase,
  TestContext,
} from './helpers/test-app.js';
import { TEST_ENV } from './test-env.js';

const PREVIOUS_KEY = randomBytes(32).toString('base64');
const UNKNOWN_KEY = randomBytes(32).toString('base64');
const BOT_TOKEN = '123456789:AAHfakeTokenForTestsOnly_abcdefghij';

/** `npm run secrets:encrypt`, run against real Postgres. */
describe('encryptStoredSecrets', () => {
  let ctx: TestContext;
  let applicationId: string;

  /** The key in use now, and no other. */
  const current = new SecretCipher(TEST_ENV.SECRETS_ENCRYPTION_KEY);
  /** What the script has during a key rotation. */
  const rotating = new SecretCipher(
    TEST_ENV.SECRETS_ENCRYPTION_KEY,
    PREVIOUS_KEY,
  );
  const underPreviousKey = (value: string) =>
    new SecretCipher(PREVIOUS_KEY).encrypt(value, applicationId);
  const underCurrentKey = (value: string) =>
    current.encrypt(value, applicationId);
  /** Reads a stored value with the current key only. */
  const open = (stored: string | null) =>
    current.decrypt(stored!, applicationId);

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
    applicationId = (await createApplication(ctx)).id;
  });
  afterAll(() => ctx.app.close());

  /** A row written directly, as it would be found in an existing database. */
  const insert = async (columns: Record<string, unknown>) =>
    (
      await ctx.prisma.endpoint.create({
        data: {
          applicationId,
          url: 'https://example.com/hook',
          secret: generateEndpointSecret(),
          ...columns,
        },
        select: { id: true },
      })
    ).id;

  const stored = async (id: string) => {
    const [row] = await ctx.prisma.$queryRaw<
      {
        secret: string;
        previous_secret: string | null;
        telegram_bot_token: string | null;
        updated_at: Date;
      }[]
    >`SELECT secret, previous_secret, telegram_bot_token, updated_at
      FROM endpoints WHERE id = ${id}`;
    return row;
  };

  const run = (cipher = rotating, options?: { batchSize: number }) =>
    encryptStoredSecrets(ctx.prisma, cipher, options);

  it('encrypts plain values in all three columns, without touching updated_at', async () => {
    const [secret, previous] = [
      generateEndpointSecret(),
      generateEndpointSecret(),
    ];
    const id = await insert({
      secret,
      previousSecret: previous,
      previousSecretExpiresAt: new Date(Date.now() + 3_600_000),
      telegramBotToken: BOT_TOKEN,
      updatedAt: new Date('2026-01-02T03:04:05.678Z'),
    });

    expect(await run()).toEqual({ checked: 1, rewritten: 1, failed: [] });

    const row = await stored(id);
    for (const value of [
      row.secret,
      row.previous_secret,
      row.telegram_bot_token,
    ]) {
      expect(value).toMatch(/^enc:v1:/);
    }
    expect(open(row.secret)).toBe(secret);
    expect(open(row.previous_secret)).toBe(previous);
    expect(open(row.telegram_bot_token)).toBe(BOT_TOKEN);
    // The endpoint did not change for its owner.
    expect(row.updated_at.toISOString()).toBe('2026-01-02T03:04:05.678Z');
  });

  it('changes nothing when run a second time', async () => {
    const id = await insert({ telegramBotToken: BOT_TOKEN });
    await run();
    const first = await stored(id);

    expect(await run()).toEqual({ checked: 1, rewritten: 0, failed: [] });

    expect(await stored(id)).toEqual(first);
  });

  it('finishes a key rotation: afterwards the current key reads everything', async () => {
    const old = generateEndpointSecret();
    const rotated = await insert({
      secret: underPreviousKey(old),
      previousSecret: underPreviousKey('whsec_dGVzdA=='),
      telegramBotToken: underPreviousKey(BOT_TOKEN),
    });
    const already = await insert({ secret: underCurrentKey(old) });
    const untouched = await stored(already);

    expect(await run()).toEqual({ checked: 2, rewritten: 1, failed: [] });

    const row = await stored(rotated);
    expect(open(row.secret)).toBe(old);
    expect(open(row.previous_secret)).toBe('whsec_dGVzdA==');
    expect(open(row.telegram_bot_token)).toBe(BOT_TOKEN);
    expect(await stored(already)).toEqual(untouched);
  });

  it('reports the endpoints it cannot read, and converts everything else', async () => {
    const unreadable = new SecretCipher(UNKNOWN_KEY).encrypt(
      'whsec_dGVzdA==',
      applicationId,
    );
    const broken = await insert({
      secret: unreadable,
      previousSecret: 'whsec_cGxhaW4=', // readable: still converted
    });
    const fine = await insert({ secret: 'whsec_cGxhaW4=' });

    const report = await run();

    expect(report).toEqual({
      checked: 2,
      rewritten: 2,
      failed: [
        {
          endpointId: broken,
          reason: 'a value cannot be decrypted with the configured keys',
        },
      ],
    });
    const row = await stored(broken);
    expect(row.secret).toBe(unreadable); // left as it was
    expect(open(row.previous_secret)).toBe('whsec_cGxhaW4=');
    expect(open((await stored(fine)).secret)).toBe('whsec_cGxhaW4=');
  });

  it('goes through every endpoint, batch after batch', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await insert({}));

    expect(await run(rotating, { batchSize: 2 })).toEqual({
      checked: 5,
      rewritten: 5,
      failed: [],
    });

    for (const id of ids) {
      expect((await stored(id)).secret).toMatch(/^enc:v1:/);
    }
  });

  /**
   * The script reads a row and writes it later. Each test holds the row's lock
   * with an uncommitted change, so the script reads the old values and its
   * write has to wait; then the change commits.
   */
  describe('while the service is running', () => {
    const runDuring = async (change: Parameters<typeof holdTransaction>[1]) => {
      const { commit, done } = await holdTransaction(ctx.prisma, change);
      const running = run();
      await waitForBlockedQuery(ctx.prisma);
      commit();
      await done;
      return running;
    };

    it('does not undo a rotation that commits between its read and its write', async () => {
      const [old, fresh] = [generateEndpointSecret(), generateEndpointSecret()];
      const id = await insert({ secret: old }); // plain
      const rotated = underCurrentKey(fresh);

      const report = await runDuring(
        (tx) => tx.$executeRaw`
          UPDATE endpoints
          SET previous_secret = secret, secret = ${rotated},
              previous_secret_expires_at = now() + interval '1 day'
          WHERE id = ${id}`,
      );

      const row = await stored(id);
      expect(row.secret).toBe(rotated);
      // The old secret the rotation copied over was converted on a second look.
      expect(row.previous_secret).toMatch(/^enc:v1:/);
      expect(open(row.previous_secret)).toBe(old);
      expect(report).toEqual({ checked: 1, rewritten: 1, failed: [] });
    });

    it('does not undo a new bot token', async () => {
      const id = await insert({ telegramBotToken: BOT_TOKEN });
      const newer = underCurrentKey('999:AAHnewTokenForTestsOnly_abcdefghij');

      await runDuring((tx) =>
        tx.endpoint.update({
          where: { id },
          data: { telegramBotToken: newer },
        }),
      );

      expect((await stored(id)).telegram_bot_token).toBe(newer);
    });

    it('is not bothered by an endpoint deleted under it', async () => {
      const id = await insert({});

      const report = await runDuring((tx) =>
        tx.endpoint.delete({ where: { id } }),
      );

      expect(report).toEqual({ checked: 1, rewritten: 0, failed: [] });
    });
  });
});
