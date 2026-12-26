'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { shouldPoll } from '@/lib/auto-refresh';
import type { DeliverySummary } from '@/lib/types';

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
  const router = useRouter();
  // Only claimed once the script runs: without JavaScript nothing refreshes.
  const [live, setLive] = useState(false);
  useEffect(() => setLive(true), []);
  useEffect(() => {
    const tick = () => {
      const hidden = document.visibilityState === 'hidden';
      if (shouldPoll(deliveries, hidden, Date.now())) router.refresh();
    };
    // Catch up once when the user comes back to the tab.
    const onVisible = () => {
      if (document.visibilityState === 'visible') router.refresh();
    };
    const timer = setInterval(tick, everyMs);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [router, deliveries, everyMs]);
  return (
    <p className="hint" role="status">
      Deliveries in progress{live && ', refreshing automatically'}.
      <noscript> Reload the page to see how they go.</noscript>
    </p>
  );
}
