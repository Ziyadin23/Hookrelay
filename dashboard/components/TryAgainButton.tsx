'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';

/**
 * Runs the server render again. `reset()` (the error boundary's) only renders
 * the client boundary again, so it can't recover from a failure that happened on
 * the server; `router.refresh()` asks the server for the page again. The
 * boundary passes its `reset` too, to clear the error once the refresh is done.
 */
export function TryAgainButton({ reset }: { reset?: () => void }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <button
      className="button button-primary"
      disabled={pending}
      onClick={() =>
        startTransition(() => {
          router.refresh();
          reset?.();
        })
      }
    >
      {pending ? 'Trying…' : 'Try again'}
    </button>
  );
}
