'use client';

import { useCallback } from 'react';
import { shouldPoll } from '@/lib/auto-refresh';
import type { DeliverySummary } from '@/lib/types';
import { useRefresh } from './useRefresh';

/**
 * Re-renders the page from the server every few seconds while a delivery is
 * due soon. The tick itself is cheap: it only calls the API when `shouldPoll`
 * says so, which also covers a far-off retry coming close as time passes.
 */
export function AutoRefresh({
  deliveries,
  everyMs = 3000,
}: {
  deliveries: Pick<DeliverySummary, 'status' | 'nextAttemptAt'>[];
  everyMs?: number;
}) {
  const isDue = useCallback(
    (tabHidden: boolean) => shouldPoll(deliveries, tabHidden, Date.now()),
    [deliveries],
  );
  const live = useRefresh(everyMs, isDue);
  return (
    <p className="hint" role="status">
      Deliveries in progress{live && ', refreshing automatically'}.
      <noscript> Reload the page to see how they go.</noscript>
    </p>
  );
}
