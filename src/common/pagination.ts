import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/** `?limit=20&cursor=<id>` */
export class PaginationQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @IsOptional()
  @IsString()
  cursor?: string;
}

export interface Page<T> {
  data: T[];
  /** Pass as `?cursor=` to get the next page; null when there are no more rows. */
  nextCursor: string | null;
}

/**
 * Prisma arguments for keyset ("cursor") pagination, newest first.
 * We fetch one extra row: if it exists, there is a next page.
 * `id` is the tie-breaker so rows with the same createdAt keep a stable order.
 */
export function pageArgs({ limit, cursor }: PaginationQueryDto) {
  return {
    take: limit + 1,
    orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  };
}

export function toPage<T extends { id: string }>(
  rows: T[],
  limit: number,
): Page<T> {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  return { data, nextCursor: hasMore ? data[data.length - 1].id : null };
}
