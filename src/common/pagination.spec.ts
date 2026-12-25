import { BadRequestException } from '@nestjs/common';
import {
  decodeCursor,
  encodeCursor,
  newerThan,
  pageArgs,
  toPage,
} from './pagination.js';

const createdAt = new Date('2026-12-14T10:44:10.123Z');
const b64 = (text: string) => Buffer.from(text).toString('base64url');

describe('cursor', () => {
  it.each([
    ['a recent row', createdAt, 'cabc123'],
    ['a cuid', createdAt, 'cmj5x0abc0000xyz123456789'],
    ['an id with - and _', createdAt, 'a-b_C'],
    ['the longest id', createdAt, 'a'.repeat(64)],
    ['the epoch', new Date(0), 'cabc123'],
    ['before 1970', new Date('1969-12-31T23:59:59.999Z'), 'cabc123'],
  ])('gives back the same position (%s)', (_label, date, id) => {
    expect(decodeCursor(encodeCursor({ createdAt: date, id }))).toEqual({
      createdAt: date,
      id,
    });
  });

  it('is safe in a URL as it is', () => {
    expect(
      encodeCursor({ createdAt, id: 'cmj5x0abc0000xyz123456789' }),
    ).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  // A cursor a client holds when a new release is deployed must keep working.
  // The literal was computed independently: base64url of "1797245050123:cabc123".
  it('keeps its format from release to release', () => {
    expect(encodeCursor({ createdAt, id: 'cabc123' })).toBe(
      'MTc5NzI0NTA1MDEyMzpjYWJjMTIz',
    );
  });

  describe('decoding something that is not a cursor', () => {
    const valid = encodeCursor({ createdAt, id: 'cabc123' });

    // A 2-character id makes the last base64 character carry 2 bits of data and
    // 4 unused bits; a decoder that ignores those bits reads `extraBits` as the
    // valid cursor, and `padded` is the same bytes with the usual "==".
    const short = encodeCursor({ createdAt, id: 'ab' });
    const padded = `${short}==`;
    const extraBits = `${short.slice(0, -1)}h`;

    it.each([
      ['an empty string', ''],
      ['text', 'not a cursor'],
      [
        'a row id, which was the cursor before opaque cursors',
        'cmj5x0abc0000xyz123456789',
      ],
      ['base64 padding', padded],
      ['the standard base64 alphabet', 'MTc5+/I0NTA1MDEyMzpjYWJjMTIz'],
      ['a line break inside', `${valid.slice(0, 8)}\n${valid.slice(8)}`],
      ['unused trailing bits', extraBits],
      ['a missing delimiter', b64('1797245050123')],
      ['a missing id', b64('1797245050123:')],
      ['a missing timestamp', b64(':cabc123')],
      ['a timestamp that is not a number', b64('yesterday:cabc123')],
      ['a fractional timestamp', b64('1797245050123.5:cabc123')],
      ['a timestamp with leading zeros', b64('01797245050123:cabc123')],
      ['a timestamp too large for a date', b64('9999999999999999:cabc123')],
      ['an id with a space', b64('1797245050123:ca bc')],
      ['an id with a second delimiter', b64('1797245050123:ca:bc')],
      ['an id with a NUL byte', b64('1797245050123:ca\u0000bc')],
      ['an id that is too long', b64(`1797245050123:${'a'.repeat(65)}`)],
    ])('returns null for %s', (_label, text) => {
      expect(decodeCursor(text)).toBeNull();
    });

    // Guards the two cases above: if Node's decoder were strict they would pass
    // for free, without showing that decodeCursor itself is.
    it("(guard) Node's lenient decoder reads the padded and extra-bit spellings as the valid cursor", () => {
      expect(Buffer.from(extraBits, 'base64url')).toEqual(
        Buffer.from(short, 'base64url'),
      );
      expect(Buffer.from(padded, 'base64url')).toEqual(
        Buffer.from(short, 'base64url'),
      );
    });
  });
});

describe('pageArgs', () => {
  const tenant = { applicationId: 'app1' };

  it('asks for one extra row, newest first, and keeps the filter as it is', () => {
    expect(pageArgs({ limit: 10 }, tenant)).toEqual({
      take: 11,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      where: tenant,
    });
  });

  it('takes an empty filter for a list that has none', () => {
    expect(pageArgs({ limit: 10 }, {})).toEqual({
      take: 11,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      where: {},
    });
  });

  // The tuple comparison alone makes Postgres read every row on one side of the
  // cursor and filter them (deep pages get slower and slower). A plain range on
  // createdAt is what an index scan can start from; see olderThan().
  it('adds the cursor to the filter, never replacing it, and bounds the scan at its createdAt', () => {
    const cursor = encodeCursor({ createdAt, id: 'cabc123' });
    expect(pageArgs({ limit: 10, cursor }, tenant).where).toMatchObject({
      AND: [tenant, { createdAt: { lte: createdAt } }],
    });
  });

  it('treats an empty cursor as no cursor', () => {
    expect(pageArgs({ limit: 10, cursor: '' }, tenant)).toEqual(
      pageArgs({ limit: 10 }, tenant),
    );
  });

  it('rejects a malformed cursor with 400 and says what to do', () => {
    const attempt = () => pageArgs({ limit: 10, cursor: 'nope' }, tenant);
    expect(attempt).toThrow(BadRequestException);
    expect(attempt).toThrow(/nextCursor/);
  });
});

describe('newerThan', () => {
  it('asks for the rows after the cursor, the id breaking a tie, from its createdAt on', () => {
    expect(newerThan({ createdAt, id: 'cabc123' })).toEqual({
      createdAt: { gte: createdAt },
      OR: [
        { createdAt: { gt: createdAt } },
        { createdAt, id: { gt: 'cabc123' } },
      ],
    });
  });
});

describe('toPage', () => {
  /** Newest first, one millisecond apart. */
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `r${i}`,
      createdAt: new Date(createdAt.getTime() - i),
    }));

  it('drops the extra row and points the cursor at the last row of the page', () => {
    const page = toPage(rows(3), 2);
    expect(page.data).toEqual(rows(2));
    expect(decodeCursor(page.nextCursor ?? '')).toEqual({
      createdAt: new Date('2026-12-14T10:44:10.122Z'),
      id: 'r1',
    });
  });

  it('returns no cursor on the last page', () => {
    expect(toPage(rows(2), 2)).toEqual({ data: rows(2), nextCursor: null });
    expect(toPage([], 2)).toEqual({ data: [], nextCursor: null });
  });
});
