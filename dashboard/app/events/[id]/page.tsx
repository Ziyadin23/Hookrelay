import { PageLink } from '@/components/PageLink';
import { redeliver, replayFailed } from '@/app/actions';
import { ActionForm } from '@/components/ActionForm';
import { AutoRefresh } from '@/components/AutoRefresh';
import { Badge } from '@/components/Badge';
import { TableScroll } from '@/components/TableScroll';
import { RelativeTime } from '@/components/Time';
import { withApiProblem } from '@/components/withApiProblem';
import { api } from '@/lib/api';
import { lookupEndpoints } from '@/lib/endpoint-lookup';
import { destination, duration, utcTime } from '@/lib/format';
import { orNotFound, orNull } from '@/lib/load';
import {
  failedReplaySummary,
  isReplayedFailure,
  isWaitingForRetry,
  latestByEndpoint,
  replayEligibility,
} from '@/lib/replay';

export const dynamic = 'force-dynamic';

export default withApiProblem(async function EventPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const [event, attempts] = await Promise.all([
    orNotFound(api.getEvent(id)),
    orNotFound(api.listAttempts(id)),
  ]);
  // Only the endpoints this event's deliveries point at, however many exist.
  // A deleted endpoint is missing from the map.
  const endpointsById = await lookupEndpoints(
    event.deliveries.map((d) => d.endpointId),
    (endpointId) => orNull(api.getEndpoint(endpointId)),
  );

  // The latest delivery per endpoint decides what can be replayed (lib/replay.ts).
  const latest = latestByEndpoint(event.deliveries);
  const failed = failedReplaySummary(latest, endpointsById);
  const anyPending = event.deliveries.some((d) => d.status === 'PENDING');
  const isLatestDelivery = (d: { id: string; endpointId: string }) =>
    latest.get(d.endpointId)?.id === d.id;
  // Deliveries waiting for their next attempt: "Retry now" brings it forward.
  const now = Date.now();
  const waiting = new Set(
    event.deliveries.filter((d) =>
      isWaitingForRetry({ ...d, isLatest: isLatestDelivery(d) }, now),
    ),
  );

  return (
    <>
      <p className="crumbs">
        <PageLink href="/events">Events</PageLink> /{' '}
        <span className="mono">{event.id}</span>
      </p>
      <div className="page-header">
        <div>
          <h1>
            {event.eventType}
            {event.isTest && <span className="tag">test</span>}
          </h1>
          <p className="muted">
            Received <RelativeTime iso={event.createdAt} /> ·{' '}
            {utcTime(event.createdAt)}
          </p>
        </div>
        <ActionForm
          action={replayFailed.bind(null, event.id)}
          variant="primary"
          disabled={failed.replayable === 0}
          reason={
            failed.skipped > 0
              ? 'Every failed endpoint is disabled or deleted'
              : 'No endpoint has a failed delivery'
          }
        >
          Replay failed deliveries
        </ActionForm>
      </div>
      {anyPending && <AutoRefresh deliveries={event.deliveries} />}

      <section className="panel">
        <h2>Payload</h2>
        <pre>{JSON.stringify(event.payload, null, 2)}</pre>
      </section>

      <section className="panel">
        <h2>Deliveries</h2>
        {waiting.size > 0 && (
          <p className="muted small">
            “Retry now” makes the waiting attempt happen now. It doesn’t add an
            attempt.
          </p>
        )}
        {event.deliveries.length === 0 ? (
          <p className="empty">
            {event.isTest
              ? 'No deliveries: the endpoint this test was sent to has been deleted.'
              : 'No deliveries: when this event arrived, no enabled endpoint was subscribed to its type, or the endpoints it went to have been deleted since. “Replay missed events” on a subscribed endpoint’s page sends it there.'}
          </p>
        ) : (
          <TableScroll label="Deliveries">
            <table>
              <thead>
                <tr>
                  <th>Endpoint</th>
                  <th>Status</th>
                  <th>Attempts</th>
                  <th>Next attempt</th>
                  <th>Last error</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {event.deliveries.map((delivery) => {
                  const endpoint = endpointsById.get(delivery.endpointId);
                  const isLatest =
                    latest.get(delivery.endpointId)?.id === delivery.id;
                  const replay = replayEligibility({
                    status: delivery.status,
                    isLatest,
                    endpoint,
                  });
                  return (
                    <tr key={delivery.id}>
                      <td>
                        <PageLink href={`/endpoints/${delivery.endpointId}`}>
                          {endpoint
                            ? destination(endpoint)
                            : delivery.endpointId}
                        </PageLink>
                        {delivery.isReplay && (
                          <span className="tag">replay</span>
                        )}
                      </td>
                      <td>
                        <Badge value={delivery.status} />
                        {isReplayedFailure({
                          status: delivery.status,
                          isLatest,
                        }) && <span className="tag">replayed</span>}
                      </td>
                      <td>{delivery.attemptCount}</td>
                      <td>
                        {delivery.nextAttemptAt ? (
                          <RelativeTime iso={delivery.nextAttemptAt} />
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="error-text">{delivery.lastError ?? ''}</td>
                      <td>
                        {waiting.has(delivery) ? (
                          <ActionForm
                            action={redeliver.bind(
                              null,
                              event.id,
                              delivery.endpointId,
                              'retry',
                            )}
                            disabled={!endpoint?.enabled}
                            reason={
                              endpoint
                                ? 'Endpoint is disabled'
                                : 'Endpoint was deleted'
                            }
                          >
                            Retry now
                          </ActionForm>
                        ) : (
                          <ActionForm
                            action={redeliver.bind(
                              null,
                              event.id,
                              delivery.endpointId,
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
      </section>

      <section className="panel">
        <h2>Attempt history</h2>
        {attempts.data.length === 0 ? (
          <p className="empty">No attempts yet.</p>
        ) : (
          <TableScroll label="Attempt history">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Endpoint</th>
                  <th>#</th>
                  <th>Outcome</th>
                  <th>HTTP</th>
                  <th>Time</th>
                  <th>Error / response</th>
                </tr>
              </thead>
              <tbody>
                {attempts.data.map((attempt) => {
                  const endpoint = endpointsById.get(attempt.endpointId);
                  return (
                    <tr key={attempt.id}>
                      <td>
                        <RelativeTime iso={attempt.createdAt} />
                      </td>
                      <td
                        className="truncate"
                        title={
                          endpoint ? destination(endpoint) : attempt.endpointId
                        }
                      >
                        {endpoint ? destination(endpoint) : attempt.endpointId}
                      </td>
                      <td>{attempt.attemptNumber}</td>
                      <td>
                        <Badge value={attempt.outcome} />
                      </td>
                      <td className="mono">{attempt.statusCode ?? '—'}</td>
                      <td>{duration(attempt.responseTimeMs)}</td>
                      <td className="response">
                        {attempt.error ? (
                          <span className="error-text">{attempt.error}</span>
                        ) : (
                          <code>{attempt.responseBody ?? ''}</code>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScroll>
        )}
      </section>
    </>
  );
});
