'use client';

import { TryAgainButton } from '@/components/TryAgainButton';

/**
 * The last resort: what no page caught. A failed call to the API is shown by the
 * page itself (components/withApiProblem.tsx); what arrives here is a bug, or an
 * error from a Server Action. In production Next.js hides the message and sends
 * only a digest, which is also in the server's log.
 */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <section className="panel error-panel">
      <h1>Something went wrong</h1>
      <p>{error.message || 'The request failed.'}</p>
      {error.digest && (
        <p>
          Reference: <code>{error.digest}</code> (the dashboard’s log has the
          details)
        </p>
      )}
      <TryAgainButton reset={reset} />
    </section>
  );
}
