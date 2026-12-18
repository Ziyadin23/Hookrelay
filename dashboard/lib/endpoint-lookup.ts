/** Pure lookup helper (no React, no Next, no API client) so it is unit-testable with node --test. */

import type { Endpoint } from './types.ts';

/**
 * Looks up exactly the endpoints in `endpointIds`, instead of listing them all.
 * The list endpoint is paginated, so a "list everything" call only knows the
 * first page. Ids are deduplicated and fetched in parallel.
 *
 * `fetchEndpoint` returns `null` for an endpoint that no longer exists. Those
 * are left out of the result, so `map.get(id)` is `undefined` for a deleted
 * endpoint. Any other error is not caught here: it is a real failure.
 */
export async function lookupEndpoints(
  endpointIds: string[],
  fetchEndpoint: (id: string) => Promise<Endpoint | null>,
): Promise<Map<string, Endpoint>> {
  const distinctIds = [...new Set(endpointIds)];
  const endpoints = await Promise.all(distinctIds.map(fetchEndpoint));

  const found = new Map<string, Endpoint>();
  for (const endpoint of endpoints) {
    if (endpoint) found.set(endpoint.id, endpoint);
  }
  return found;
}
