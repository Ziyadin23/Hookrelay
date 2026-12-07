'use client';

/** Shown when the API is unreachable, misconfigured, or refuses an action. */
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
      <button className="button button-primary" onClick={reset}>
        Try again
      </button>
    </section>
  );
}
