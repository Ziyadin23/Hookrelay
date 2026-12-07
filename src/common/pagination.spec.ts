import { pageArgs, toPage } from './pagination.js';

describe('pageArgs', () => {
  it('asks for one extra row, newest first', () => {
    expect(pageArgs({ limit: 10 })).toEqual({
      take: 11,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  });

  it('starts after the cursor row when one is given', () => {
    expect(pageArgs({ limit: 10, cursor: 'abc' })).toMatchObject({
      cursor: { id: 'abc' },
      skip: 1,
    });
  });
});

describe('toPage', () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `r${i}` }));

  it('returns a cursor when the extra row exists', () => {
    expect(toPage(rows(3), 2)).toEqual({
      data: [{ id: 'r0' }, { id: 'r1' }],
      nextCursor: 'r1',
    });
  });

  it('returns no cursor on the last page', () => {
    expect(toPage(rows(2), 2)).toEqual({ data: rows(2), nextCursor: null });
    expect(toPage([], 2)).toEqual({ data: [], nextCursor: null });
  });
});
