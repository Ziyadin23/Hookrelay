import Link from 'next/link';
import { replayFailed, replayToEndpoint } from '@/app/actions';
import { AutoRefresh } from '@/components/AutoRefresh';
import { Badge } from '@/components/Badge';
import { SubmitButton } from '@/components/SubmitButton';
import { withApiProblem } from '@/components/withApiProblem';
import { api } from '@/lib/api';
import { lookupEndpoints } from '@/lib/endpoint-lookup';
import { destination, duration, relativeTime } from '@/lib/format';
import { orNotFound, orNull } from '@/lib/load';
import type { DeliverySummary } from '@/lib/types';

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

  // The latest delivery per endpoint decides whether "replay failed" has work to do.
  const latest = new Map<string, DeliverySummary>();
  for (const delivery of event.deliveries)
    latest.set(delivery.endpointId, delivery);
  const anyFailed = [...latest.values()].some((d) => d.status === 'FAILED');
  const anyPending = event.deliveries.some((d) => d.status === 'PENDING');

  return (
    <>
      <p className="crumbs">
        <Link href="/events">Events</Link> /{' '}
        <span className="mono">{event.id}</span>
      </p>
      <div className="page-header">
        <div>
          <h1>{event.eventType}</h1>
          <p className="muted" title={event.createdAt}>
            Received {relativeTime(event.createdAt)} ·{' '}
            {new Date(event.createdAt).toLocaleString()}
          </p>
        </div>
        <form action={replayFailed.bind(null, event.id)}>
          <SubmitButton
            variant="primary"
            disabled={!anyFailed}
            title={anyFailed ? undefined : 'No endpoint has a failed delivery'}
          >
            Replay failed deliveries
          </SubmitButton>
        </form>
      </div>
      {anyPending && <AutoRefresh deliveries={event.deliveries} />}

      <section className="panel">
        <h2>Payload</h2>
        <pre>{JSON.stringify(event.payload, null, 2)}</pre>
      </section>

      <section className="panel">
        <h2>Deliveries</h2>
        {event.deliveries.length === 0 ? (
          <p className="empty">
            No endpoint was subscribed to this event type.
          </p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Endpoint</th>
                <th>Status</th>
                <th>Attempts</th>
                <th>Next attempt</th>
                <th>Last error</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {event.deliveries.map((delivery) => {
                const endpoint = endpointsById.get(delivery.endpointId);
                const replayBlockedReason = !endpoint
                  ? 'Endpoint was deleted'
                  : !endpoint.enabled
                    ? 'Endpoint is disabled'
                    : undefined;
                return (
                  <tr key={delivery.id}>
                    <td>
                      <Link href={`/endpoints/${delivery.endpointId}`}>
                        {endpoint ? destination(endpoint) : delivery.endpointId}
                      </Link>
                      {delivery.isReplay && <span className="tag">replay</span>}
                    </td>
                    <td>
                      <Badge value={delivery.status} />
                    </td>
                    <td>{delivery.attemptCount}</td>
                    <td>
                      {delivery.nextAttemptAt
                        ? relativeTime(delivery.nextAttemptAt)
                        : '—'}
                    </td>
                    <td className="error-text">{delivery.lastError ?? ''}</td>
                    <td>
                      <form
                        action={replayToEndpoint.bind(
                          null,
                          event.id,
                          delivery.endpointId,
                        )}
                      >
                        <SubmitButton
                          disabled={
                            delivery.status === 'PENDING' ||
                            replayBlockedReason !== undefined
                          }
                          title={replayBlockedReason}
                        >
                          Replay
                        </SubmitButton>
                      </form>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className="panel">
        <h2>Attempt history</h2>
        {attempts.data.length === 0 ? (
          <p className="empty">No attempts yet.</p>
        ) : (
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
                    <td title={attempt.createdAt}>
                      {relativeTime(attempt.createdAt)}
                    </td>
                    <td className="truncate">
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
        )}
      </section>
    </>
  );
});
