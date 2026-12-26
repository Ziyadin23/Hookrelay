'use client';

import { useRefresh } from './useRefresh';

const whileVisible = (tabHidden: boolean) => !tabHidden;

/**
 * Asks the server for the overview again every minute while the tab is
 * visible, and says so, with the time the numbers are from if there are any.
 */
export function RefreshEveryMinute({ asOf }: { asOf?: string }) {
  const live = useRefresh(60_000, whileVisible);
  return (
    <p className="muted small">
      {asOf && `As of ${asOf}. `}
      {live && (asOf ? 'Updates every minute.' : 'Trying again every minute.')}
      <noscript>Reload the page for new numbers.</noscript>
    </p>
  );
}
