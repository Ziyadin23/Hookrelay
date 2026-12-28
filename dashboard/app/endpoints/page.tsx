import { PageLink } from '@/components/PageLink';
import { setEndpointEnabled } from '@/app/actions';
import { ActionForm } from '@/components/ActionForm';
import { Badge } from '@/components/Badge';
import { InvalidListParams } from '@/components/InvalidListParams';
import { Notice } from '@/components/Notice';
import { TableScroll } from '@/components/TableScroll';
import { withApiProblem } from '@/components/withApiProblem';
import { api } from '@/lib/api';
import { destination } from '@/lib/format';
import { parseListParams, type SearchParams } from '@/lib/list-params';
import { orBadRequest } from '@/lib/load';
import { nextPageHref } from '@/lib/pager';

export const dynamic = 'force-dynamic';

export default withApiProblem(async function EndpointsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const query = await searchParams;
  const { cursor } = parseListParams(query);
  const endpoints = await orBadRequest(api.listEndpoints({ cursor }));

  return (
    <>
      {query.deleted !== undefined && <Notice>Endpoint deleted.</Notice>}
      <div className="page-header">
        <h1>Endpoints</h1>
        <PageLink href="/endpoints/new" className="button button-primary">
          New endpoint
        </PageLink>
      </div>
      {endpoints === null ? (
        <InvalidListParams firstPage="/endpoints" />
      ) : endpoints.data.length === 0 ? (
        <p className="empty">
          No endpoints yet.{' '}
          <PageLink href="/endpoints/new">Create one</PageLink> to start
          receiving events.
        </p>
      ) : (
        <TableScroll label="Endpoints">
          <table>
            <thead>
              <tr>
                <th>Destination</th>
                <th>Event types</th>
                <th>Status</th>
                <th>Failure streak</th>
                <th>Rate limit</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {endpoints.data.map((endpoint) => (
                <tr key={endpoint.id}>
                  <td>
                    <PageLink
                      href={`/endpoints/${endpoint.id}`}
                      className="strong"
                    >
                      {destination(endpoint)}
                    </PageLink>
                    {endpoint.type === 'TELEGRAM' && (
                      <span className="tag">telegram</span>
                    )}
                    {endpoint.description && (
                      <div className="muted description">
                        {endpoint.description}
                      </div>
                    )}
                  </td>
                  <td>
                    {endpoint.eventTypes.length ? (
                      endpoint.eventTypes.join(', ')
                    ) : (
                      <span className="muted">all</span>
                    )}
                  </td>
                  <td>
                    <Badge value={endpoint.enabled ? 'enabled' : 'disabled'} />
                    {endpoint.disabledReason && (
                      <div className="error-text small">
                        {endpoint.disabledReason}
                      </div>
                    )}
                  </td>
                  <td>{endpoint.consecutiveFailures}</td>
                  <td>
                    {endpoint.rateLimitPerSecond
                      ? `${endpoint.rateLimitPerSecond}/s`
                      : '—'}
                  </td>
                  <td>
                    <ActionForm
                      action={setEndpointEnabled.bind(
                        null,
                        endpoint.id,
                        !endpoint.enabled,
                      )}
                      variant={endpoint.enabled ? 'danger' : 'primary'}
                    >
                      {endpoint.enabled ? 'Disable' : 'Enable'}
                    </ActionForm>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}

      {/* "all" is every type but one. Said once, not in every row. */}
      {endpoints?.data.some((endpoint) => !endpoint.eventTypes.length) && (
        <p className="muted small">
          “all” leaves out <code>hookrelay.endpoint.disabled</code>: to get it,
          an endpoint has to name it.
        </p>
      )}

      {endpoints?.nextCursor && (
        <p className="pager">
          <PageLink href={nextPageHref('/endpoints', {}, endpoints.nextCursor)}>
            Older endpoints →
          </PageLink>
        </p>
      )}
    </>
  );
});
