import { jest } from '@jest/globals';
import { Logger, type ExecutionContext } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ApiKeyGuard } from './api-key.guard.js';
import { generateApiKey } from './api-key.js';

/** A guard on a fake database, which answers its lookups with `rows`, in turn. */
function setUp(...rows: (object | null)[]) {
  const findUnique = jest.fn(async () => rows.shift() ?? null);
  const $executeRaw = jest.fn(async () => 1);
  const prisma = { application: { findUnique }, $executeRaw };
  const guard = new ApiKeyGuard(prisma as unknown as PrismaService);
  return { guard, findUnique, $executeRaw };
}

/** A request with a key of ours, as the guard sees it. */
function request() {
  const headers = { authorization: `Bearer ${generateApiKey().key}` };
  const http = { getRequest: () => ({ headers }) };
  return { switchToHttp: () => http } as unknown as ExecutionContext;
}

const shop = { id: 'app_1', name: 'Shop' };
/** The same application found by its replaced key, last used `msAgo` ago. */
const replaced = (msAgo: number | null) => ({
  ...shop,
  previousKeyLastUsedAt: msAgo === null ? null : new Date(Date.now() - msAgo),
});

describe('ApiKeyGuard', () => {
  it('finds a current key with one lookup', async () => {
    const { guard, findUnique } = setUp(shop);

    await expect(guard.canActivate(request())).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('looks for a replaced key only when no current key matches', async () => {
    const { guard, findUnique } = setUp(null, replaced(null));

    await expect(guard.canActivate(request())).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('refuses an unknown key after those two lookups', async () => {
    const { guard, findUnique } = setUp(null, null);

    await expect(guard.canActivate(request())).rejects.toThrow(
      'Invalid API key',
    );
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  describe('the time the replaced key was last used', () => {
    it('is not written for a current key', async () => {
      const { guard, $executeRaw } = setUp(shop);

      await guard.canActivate(request());
      expect($executeRaw).not.toHaveBeenCalled();
    });

    it.each([
      ['it has none yet', null],
      ['it is more than a minute old', 61_000],
    ])('is written when %s', async (_label, msAgo) => {
      const { guard, $executeRaw } = setUp(null, replaced(msAgo));

      await guard.canActivate(request());
      expect($executeRaw).toHaveBeenCalledTimes(1);
    });

    it('is not written again within a minute', async () => {
      const { guard, $executeRaw } = setUp(null, replaced(50_000));

      await guard.canActivate(request());
      expect($executeRaw).not.toHaveBeenCalled();
    });

    it('lets the request in when the write fails, and tries again later', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => {});
      const { guard, $executeRaw } = setUp(
        null,
        replaced(null),
        null,
        replaced(null),
      );
      $executeRaw.mockRejectedValueOnce(new Error('the database is gone'));

      await expect(guard.canActivate(request())).resolves.toBe(true);
      // The failure is handled after the answer.
      await new Promise(setImmediate);
      expect(warn).toHaveBeenCalledWith(
        { applicationId: 'app_1', error: 'Error: the database is gone' },
        expect.any(String),
      );
      await expect(guard.canActivate(request())).resolves.toBe(true);
      expect($executeRaw).toHaveBeenCalledTimes(2);
      warn.mockRestore();
    });
  });
});
