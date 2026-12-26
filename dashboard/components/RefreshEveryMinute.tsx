'use client';

import type { ReactNode } from 'react';
import { useRefresh } from './useRefresh';

const whileVisible = (tabHidden: boolean) => !tabHidden;

/**
 * Asks the server for the page again every minute while the tab is visible. Its
 * children say so, under the numbers' time.
 */
export function RefreshEveryMinute({ children }: { children: ReactNode }) {
  useRefresh(60_000, whileVisible);
  return <p className="muted small">{children}</p>;
}
