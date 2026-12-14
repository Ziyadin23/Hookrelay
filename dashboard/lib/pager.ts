/** Pure link helper (no React, no Next) so it is unit-testable with node --test. */

/**
 * Link to the next page of a list: the filters that are on, plus the API's
 * `nextCursor`. The cursor is opaque: it goes back exactly as received and is
 * never looked into (its format is the API's business and may change).
 */
export function nextPageHref(
  path: string,
  filters: Record<string, string | undefined>,
  nextCursor: string,
): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(filters)) {
    if (value) params.set(name, value);
  }
  params.set('cursor', nextCursor);
  return `${path}?${params}`;
}
