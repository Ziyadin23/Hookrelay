'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/**
 * Asks the server for the page again every `everyMs`, if `isDue` says so then,
 * and once when a hidden tab comes back.
 */
export function useRefresh(
  everyMs: number,
  isDue: (tabHidden: boolean) => boolean,
) {
  const router = useRouter();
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
}
