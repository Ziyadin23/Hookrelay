import { PageLink } from '@/components/PageLink';
import {
  redeliver,
  replayMissed,
  sendTestEvent,
  setEndpointEnabled,
  signingSecret,
} from '@/app/actions';
import { ActionForm } from '@/components/ActionForm';
import { Badge } from '@/components/Badge';
import { InvalidListParams } from '@/components/InvalidListParams';
import { Notice } from '@/components/Notice';
import { ReplayMissed } from '@/components/ReplayMissed';
import { TableScroll } from '@/components/TableScroll';
import { SigningSecret } from '@/components/SigningSecret';
import { RelativeTime } from '@/components/Time';
import { withApiProblem } from '@/components/withApiProblem';
import { api } from '@/lib/api';
import { destination } from '@/lib/format';
import { parseListParams, type SearchParams } from '@/lib/list-params';
import { orBadRequest, orNotFound } from '@/lib/load';
import { nextPageHref } from '@/lib/pager';
import { isReplayedFailure, replayEligibility } from '@/lib/replay';
import type { DeliveryStatus, Endpoint } from '@/lib/types';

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
  const query = await searchParams;
  const { status: rawStatus, cursor } = parseListParams(query);
  const status = FILTERS.find((f) => f.status === rawStatus)?.status;
  const [endpoint, deliveries] = await Promise.all([
    orNotFound(api.getEndpoint(id)),
    orBadRequest(
      orNotFound(api.listEndpointDeliveries(id, { status, cursor })),
    ),
  ]);
  // The first page of the whole list is empty: nothing was sent here yet.
  const nothingSentYet = !status && !cursor && deliveries?.data.length === 0;

  return (
    <>
      <p className="crumbs">
        <PageLink href="/endpoints">Endpoints</PageLink> /{' '}
        <span className="mono">{endpoint.id}</span>
      </p>
      {query.created !== undefined && <Notice>Endpoint created.</Notice>}
      {query.saved !== undefined && <Notice>Changes saved.</Notice>}
      <div className="page-header">
        <div>
          <h1 className="break">{destination(endpoint)}</h1>
          <p className="muted">
            {endpoint.type === 'TELEGRAM' ? 'Telegram' : 'HTTP'} ·{' '}
            {endpoint.eventTypes.length
              ? endpoint.eventTypes.join(', ')
              : 'all event types except hookrelay.endpoint.disabled'}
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
        <div className="header-actions">
          <ActionForm
            action={sendTestEvent.bind(null, endpoint.id)}
            disabled={!endpoint.enabled}
            reason="Endpoint is disabled"
          >
            Send test event
          </ActionForm>
          <PageLink
            href={`/endpoints/${endpoint.id}/edit`}
            className="button button-secondary"
          >
            Edit
          </PageLink>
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
        </div>
      </div>

      {/* Requests to Telegram aren't signed. */}
      {endpoint.type === 'HTTP' && (
        <SigningSecret
          action={signingSecret.bind(null, endpoint.id)}
          nothingSentYet={nothingSentYet}
        />
      )}
      <ReplayMissed
        action={replayMissed.bind(null, endpoint.id)}
        enabled={endpoint.enabled}
      />

      <nav className="tabs" aria-label="Filter deliveries by status">
        {FILTERS.map((filter) => (
          <PageLink
            key={filter.label}
            href={
              filter.status
                ? `/endpoints/${id}?status=${filter.status}`
                : `/endpoints/${id}`
            }
            aria-current={filter.status === status ? 'page' : undefined}
          >
            {filter.label}
          </PageLink>
        ))}
      </nav>

      {deliveries === null ? (
        <InvalidListParams firstPage={`/endpoints/${id}`} />
      ) : nothingSentYet ? (
        <NextSteps endpoint={endpoint} />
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
                // Replay is offered on the latest delivery of an event only. The
                // API says which that is, also when the newer one is filtered
                // out or on another page. A replay made after this page loaded
                // is not in it: while that one is pending, the API answers 409,
                // and the button shows why.
                const isLatest = !delivery.hasNewerDelivery;
                const replay = replayEligibility({
                  status: delivery.status,
                  isLatest,
                  endpoint,
                });
                return (
                  <tr key={delivery.id}>
                    <td>
                      <PageLink
                        href={`/events/${delivery.eventId}`}
                        className="strong"
                      >
                        {delivery.eventType}
                      </PageLink>
                      {delivery.isReplay && <span className="tag">replay</span>}
                      <div className="mono muted small">{delivery.eventId}</div>
                    </td>
                    <td>
                      <Badge value={delivery.status} />
                      {isReplayedFailure({
                        status: delivery.status,
                        isLatest,
                      }) && <span className="tag">replayed</span>}
                    </td>
                    <td>{delivery.attemptCount}</td>
                    <td className="error-text">{delivery.lastError ?? ''}</td>
                    <td>
                      <RelativeTime iso={delivery.createdAt} />
                    </td>
                    <td>
                      {delivery.status === 'FAILED' && (
                        <ActionForm
                          action={redeliver.bind(
                            null,
                            delivery.eventId,
                            endpoint.id,
                            'replay',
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
          <PageLink
            href={nextPageHref(
              `/endpoints/${id}`,
              { status },
              deliveries.nextCursor,
            )}
          >
            Older →
          </PageLink>
        </p>
      )}
    </>
  );
});

/** What to do with an endpoint that nothing has been sent to yet. */
function NextSteps({ endpoint }: { endpoint: Endpoint }) {
  const { eventTypes } = endpoint;
  // One type as the example: the whole list is in the header. Never one of
  // Hookrelay's own: sent by hand, it would be a made-up outage notice.
  const example = eventTypes.find((type) => !type.startsWith('hookrelay.'));
  const onlyOwnTypes = eventTypes.length > 0 && !example;
  const send = onlyOwnTypes ? (
    <>Press “Send test event” above.</>
  ) : (
    <>
      Press “Send test event” above, or send an event
      {example && ` it is subscribed to, such as ${example},`} with{' '}
      <code>POST /v1/events</code>.
    </>
  );
  return (
    <section className="panel" aria-labelledby="next-steps">
      <h2 id="next-steps">No deliveries yet</h2>
      {!endpoint.enabled && (
        <p>Enable the endpoint first: a disabled one receives nothing.</p>
      )}
      {endpoint.type === 'HTTP' ? (
        <ol>
          <li>Copy the signing secret above into your receiver.</li>
          <li>
            Have the receiver check it: see “How to verify a webhook” above.
          </li>
          <li>{send}</li>
        </ol>
      ) : (
        <p>{send} It arrives in the chat.</p>
      )}
      {onlyOwnTypes && eventTypes.includes('hookrelay.endpoint.disabled') && (
        <p>
          A real <code>hookrelay.endpoint.disabled</code> event comes when
          Hookrelay disables another of your endpoints.
        </p>
      )}
    </section>
  );
}
