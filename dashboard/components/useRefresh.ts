'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

/**
 * Asks the server for the page again every `everyMs`, if `isDue` says so then,
 * and once when a hidden tab comes back. Returns true once the script runs:
 * without JavaScript nothing refreshes, so a page claims it only then.
 */
export function useRefresh(
  everyMs: number,
  isDue: (tabHidden: boolean) => boolean,
): boolean {
  const router = useRouter();
  const [live, setLive] = useState(false);
  useEffect(() => setLive(true), []);
  useEffect(() => {
    const tick = () => {
      if (isDue(document.visibilityState === 'hidden')) router.refresh();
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
  }, [router, everyMs, isDue]);
  return live;
}
