/** Pure helper (no React, no Next) so it is unit-testable with node --test. */

/**
 * What Next gives a page as `searchParams`. A param that is repeated
 * (`?type=a&type=b`) arrives as an array.
 */
export type SearchParams = Record<string, string | string[] | undefined>;

export interface ListParams {
  /** `?type=` as it was typed, so the filter box can show it again. */
  type: string | undefined;
  /** `type` is set, but the API would refuse it with a 400. */
  typeInvalid: boolean;
  /** `?status=` as it was typed. The page checks it against its own tabs. */
  status: string | undefined;
  /** `?cursor=` as it came. It is opaque: the API is the one that judges it. */
  cursor: string | undefined;
}

/**
 * The API's rule for an event type: `EVENT_TYPE_PATTERN` in
 * src/common/validation.ts, which answers 400 to anything else. The dashboard
 * is its own package and cannot import it, so keep the two the same.
 */
const EVENT_TYPE_PATTERN = /^[a-zA-Z0-9_.-]{1,100}$/;

/** The first value of a param, or `undefined` when it is missing or empty. */
function firstValue(value: string | string[] | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return first || undefined;
}

/**
 * What a list page needs from its `searchParams`: the first value of each
 * param, and whether the type is one the API would refuse, so the page can say
 * so itself instead of sending it and getting a 400.
 */
export function parseListParams(searchParams: SearchParams): ListParams {
  const type = firstValue(searchParams.type);
  return {
    type,
    typeInvalid: type !== undefined && !EVENT_TYPE_PATTERN.test(type),
    status: firstValue(searchParams.status),
    cursor: firstValue(searchParams.cursor),
  };
}
