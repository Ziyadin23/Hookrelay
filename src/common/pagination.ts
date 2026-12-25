import { BadRequestException } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/** `?limit=20&cursor=<nextCursor of the previous page>` */
export class PaginationQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  /**
   * The `nextCursor` of the previous page, passed back unchanged. It is opaque:
   * don't build or parse it (its format may change). A malformed one is a 400.
   */
  @IsOptional()
  @IsString()
  cursor?: string;
}

export interface Page<T> {
  data: T[];
  /** Pass as `?cursor=` to get the next page; null when there are no more rows. */
  nextCursor: string | null;
}

/** Where a page stopped: the last row it showed. */
export interface PageCursor {
  createdAt: Date;
  id: string;
}

/**
 * A cursor is the position of the last row of a page: its `createdAt` (epoch
 * milliseconds, which is exactly what a `timestamp(3)` column stores) and its
 * `id`, written "1797245050123:cmj5x0abc0000xyz123456789" and then base64url
 * encoded. The row itself is never looked up, so it may be gone by the time
 * the cursor comes back.
 */
const CURSOR_TEXT = /^(-?\d{1,15}):([A-Za-z0-9_-]{1,64})$/;

export function encodeCursor({ createdAt, id }: PageCursor): string {
  return Buffer.from(`${createdAt.getTime()}:${id}`).toString('base64url');
}

/** null unless `cursor` is exactly what `encodeCursor` produces. */
export function decodeCursor(cursor: string): PageCursor | null {
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  const match = CURSOR_TEXT.exec(text);
  if (!match) return null;
  const position = { createdAt: new Date(Number(match[1])), id: match[2] };
  // Buffer.from is lenient: it skips whitespace, accepts "=" padding and the
  // "+" "/" alphabet, and ignores unused bits. Insist on one spelling.
  return encodeCursor(position) === cursor ? position : null;
}

/**
 * Rows after `cursor` in newest-first order: (createdAt, id) < (cursor's).
 *
 * The `lte` line adds nothing to the result: the OR already says it. It is
 * there because Postgres can start an index scan from a plain range but not
 * from an OR, so without it every page reads and discards all the rows between
 * the newest one and the cursor, and deeper pages cost more.
 */
function olderThan({ createdAt, id }: PageCursor) {
  return {
    createdAt: { lte: createdAt },
    OR: [
      { createdAt: { lt: createdAt } },
      { createdAt, id: { lt: id } }, // the same millisecond: the id decides
    ],
  };
}

/**
 * Rows after `cursor` in oldest-first order: (createdAt, id) > (cursor's). The
 * mirror image of olderThan(), with the same plain range for the index scan.
 */
export function newerThan({ createdAt, id }: PageCursor) {
  return {
    createdAt: { gte: createdAt },
    OR: [{ createdAt: { gt: createdAt } }, { createdAt, id: { gt: id } }],
  };
}

/** The position `cursor` stands for; 400 unless it is one we handed out. */
export function readCursor(cursor: string): PageCursor {
  const position = decodeCursor(cursor);
  if (!position) {
    throw new BadRequestException(
      'cursor is not valid; pass the nextCursor of a previous response, unchanged',
    );
  }
  return position;
}

/**
 * Prisma arguments for keyset ("cursor") pagination, newest first. Spread them
 * into `findMany`, and give the list's own filter (the tenant scope!) here
 * rather than as a separate `where`: the cursor's condition is merged into the
 * same `where`, and a second `where` key in the call would replace one of them.
 *
 * We fetch one extra row: if it exists, there is a next page.
 * `id` is the tie-breaker so rows with the same createdAt keep a stable order.
 */
export function pageArgs<W extends object>(
  { limit, cursor }: PaginationQueryDto,
  where: W,
) {
  // An empty `?cursor=` has always meant "from the start".
  const after = cursor ? readCursor(cursor) : undefined;
  return {
    take: limit + 1,
    orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
    where: after ? { AND: [where, olderThan(after)] } : where,
  };
}

/** `rows` come from `pageArgs`; each needs the `createdAt` and `id` a cursor is made of. */
export function toPage<T extends PageCursor>(
  rows: T[],
  limit: number,
): Page<T> {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  return {
    data,
    nextCursor: hasMore ? encodeCursor(data[data.length - 1]) : null,
  };
}
