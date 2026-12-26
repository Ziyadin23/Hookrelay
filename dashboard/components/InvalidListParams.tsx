import { PageLink } from '@/components/PageLink';

/**
 * Shown in place of a list when the API refused its filter or cursor (a
 * hand-edited URL). `firstPage` has no params, so the link cannot fail again.
 */
export function InvalidListParams({ firstPage }: { firstPage: string }) {
  return (
    <p className="empty">
      <span className="error-text">Invalid filter or cursor.</span>{' '}
      <PageLink href={firstPage}>Back to the first page</PageLink>
    </p>
  );
}
