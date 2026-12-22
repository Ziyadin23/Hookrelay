import Link from 'next/link';
import { replayToEndpoint, setEndpointEnabled } from '@/app/actions';
import { ActionForm } from '@/components/ActionForm';
import { Badge } from '@/components/Badge';
import { InvalidListParams } from '@/components/InvalidListParams';
import { TableScroll } from '@/components/TableScroll';
import { RelativeTime } from '@/components/Time';
import { withApiProblem } from '@/components/withApiProblem';
import { api } from '@/lib/api';
import { destination } from '@/lib/format';
import { parseListParams, type SearchParams } from '@/lib/list-params';
import { orBadRequest, orNotFound } from '@/lib/load';
import { nextPageHref } from '@/lib/pager';
import { latestRowIds, replayEligibility } from '@/lib/replay';
import type { DeliveryStatus } from '@/lib/types';

export const dynamic = 'force-dynamic';

const FILTERS: { label: string; status?: DeliveryStatus }[] = [
  { label: 'All' },
  { label: 'Failed (dead-letter)', status: 'FAILED' },
  { label: 'Pending', status: 'PENDING' },
  { label: 'Succeeded', status: 'SUCCEEDED' },
];

export default withApiProblem(async function EndpointPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { id } = await params;
  const { status: rawStatus, cursor } = parseListParams(await searchParams);
  const status = FILTERS.find((f) => f.status === rawStatus)?.status;
  const [endpoint, deliveries] = await Promise.all([
    orNotFound(api.getEndpoint(id)),
    orBadRequest(
      orNotFound(api.listEndpointDeliveries(id, { status, cursor })),
    ),
  ]);

  // Only the newest row of an event can be replayed. This page knows the rows
  // it shows (newest first); a newer one hidden by the filter or on an earlier
  // page is not known here, and the API's 409 comes back as a message.
  const latestIds = latestRowIds(deliveries?.data ?? []);

  return (
    <>
      <p className="crumbs">
        <Link href="/endpoints">Endpoints</Link> /{' '}
        <span className="mono">{endpoint.id}</span>
      </p>
      <div className="page-header">
        <div>
          <h1 className="break">{destination(endpoint)}</h1>
          <p className="muted">
            {endpoint.type === 'TELEGRAM' ? 'Telegram' : 'HTTP'} ·{' '}
            {endpoint.eventTypes.length
              ? endpoint.eventTypes.join(', ')
              : 'all event types'}
            {endpoint.rateLimitPerSecond
              ? ` · max ${endpoint.rateLimitPerSecond}/s`
              : ''}
          </p>
          <p>
            <Badge value={endpoint.enabled ? 'enabled' : 'disabled'} />{' '}
            {endpoint.disabledReason && (
              <span className="error-text">{endpoint.disabledReason}</span>
            )}
          </p>
        </div>
        <ActionForm
          action={setEndpointEnabled.bind(null, endpoint.id, !endpoint.enabled)}
          variant={endpoint.enabled ? 'danger' : 'primary'}
        >
          {endpoint.enabled ? 'Disable' : 'Enable'}
        </ActionForm>
      </div>

      <nav className="tabs" aria-label="Filter deliveries by status">
        {FILTERS.map((filter) => (
          <Link
            key={filter.label}
            href={
              filter.status
                ? `/endpoints/${id}?status=${filter.status}`
                : `/endpoints/${id}`
            }
            aria-current={filter.status === status ? 'page' : undefined}
          >
            {filter.label}
          </Link>
        ))}
      </nav>

      {deliveries === null ? (
        <InvalidListParams firstPage={`/endpoints/${id}`} />
      ) : deliveries.data.length === 0 ? (
        <p className="empty">Nothing here.</p>
      ) : (
        <TableScroll label="Deliveries">
          <table>
            <thead>
              <tr>
                <th>Event</th>
                <th>Status</th>
                <th>Attempts</th>
                <th>Last error</th>
                <th>Created</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {deliveries.data.map((delivery) => {
                const replay = replayEligibility({
                  status: delivery.status,
                  isLatest: latestIds.has(delivery.id),
                  endpoint,
                });
                return (
                  <tr key={delivery.id}>
                    <td>
                      <Link
                        href={`/events/${delivery.eventId}`}
                        className="strong"
                      >
                        {delivery.eventType}
                      </Link>
                      {delivery.isReplay && <span className="tag">replay</span>}
                      <div className="mono muted small">{delivery.eventId}</div>
                    </td>
                    <td>
                      <Badge value={delivery.status} />
                    </td>
                    <td>{delivery.attemptCount}</td>
                    <td className="error-text">{delivery.lastError ?? ''}</td>
                    <td>
                      <RelativeTime iso={delivery.createdAt} />
                    </td>
                    <td>
                      {delivery.status === 'FAILED' && (
                        <ActionForm
                          action={replayToEndpoint.bind(
                            null,
                            delivery.eventId,
                            endpoint.id,
                          )}
                          disabled={!replay.ok}
                          reason={replay.ok ? undefined : replay.reason}
                        >
                          Replay
                        </ActionForm>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScroll>
      )}

      {deliveries?.nextCursor && (
        <p className="pager">
          <Link
            href={nextPageHref(
              `/endpoints/${id}`,
              { status },
              deliveries.nextCursor,
            )}
          >
            Older →
          </Link>
        </p>
      )}
    </>
  );
});
