import { jest } from '@jest/globals';
import type { ExecutionContext } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ApiKeyGuard } from './api-key.guard.js';
import { generateApiKey } from './api-key.js';

/** A guard on a fake database, which answers its lookups with `rows`, in turn. */
function setUp(...rows: (object | null)[]) {
  const findUnique = jest.fn(async () => rows.shift() ?? null);
  const prisma = { application: { findUnique } };
  const guard = new ApiKeyGuard(prisma as unknown as PrismaService);
  return { guard, findUnique };
}

/** A request with a key of ours, as the guard sees it. */
function request() {
  const headers = { authorization: `Bearer ${generateApiKey().key}` };
  const http = { getRequest: () => ({ headers }) };
  return { switchToHttp: () => http } as unknown as ExecutionContext;
}

const shop = { id: 'app_1', name: 'Shop' };

describe('ApiKeyGuard', () => {
  it('finds a current key with one lookup', async () => {
    const { guard, findUnique } = setUp(shop);

    await expect(guard.canActivate(request())).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('looks for a replaced key only when no current key matches', async () => {
    const { guard, findUnique } = setUp(null, shop);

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
});
