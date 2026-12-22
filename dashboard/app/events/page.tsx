import Link from 'next/link';
import { Badge } from '@/components/Badge';
import { InvalidListParams } from '@/components/InvalidListParams';
import { withApiProblem } from '@/components/withApiProblem';
import { api } from '@/lib/api';
import { relativeTime } from '@/lib/format';
import { parseListParams, type SearchParams } from '@/lib/list-params';
import { orBadRequest } from '@/lib/load';
import { nextPageHref } from '@/lib/pager';

export const dynamic = 'force-dynamic';

export default withApiProblem(async function EventsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { type, typeInvalid, cursor } = parseListParams(await searchParams);
  const header = (
    <div className="page-header">
      <h1>Events</h1>
      <form className="filter" action="/events">
        <input
          name="type"
          defaultValue={type}
          placeholder="Filter by type, e.g. order.paid"
        />
        <button className="button button-secondary">Filter</button>
        {type && <Link href="/events">Clear</Link>}
        {typeInvalid && <span className="error-text">Invalid event type</span>}
      </form>
    </div>
  );

  // The API answers 400 to this type, so don't ask it.
  if (typeInvalid) return header;

  const page = await orBadRequest(api.listEvents({ eventType: type, cursor }));
  if (page === null) {
    return (
      <>
        {header}
        <InvalidListParams firstPage="/events" />
      </>
    );
  }

  return (
    <>
      {header}

      {page.data.length === 0 ? (
        <p className="empty">No events yet. Send one with POST /v1/events.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Event ID</th>
              <th>Deliveries</th>
              <th>Received</th>
            </tr>
          </thead>
          <tbody>
            {page.data.map((event) => {
              const { PENDING, SUCCEEDED, FAILED } = event.deliveryCounts;
              return (
                <tr key={event.id}>
                  <td>
                    <Link href={`/events/${event.id}`} className="strong">
                      {event.eventType}
                    </Link>
                  </td>
                  <td className="mono">{event.id}</td>
                  <td className="badges">
                    {SUCCEEDED + PENDING + FAILED === 0 && (
                      <span className="muted">none</span>
                    )}
                    {SUCCEEDED > 0 && (
                      <Badge
                        value="SUCCEEDED"
                        label={`${SUCCEEDED} succeeded`}
                      />
                    )}
                    {PENDING > 0 && (
                      <Badge value="PENDING" label={`${PENDING} pending`} />
                    )}
                    {FAILED > 0 && (
                      <Badge value="FAILED" label={`${FAILED} failed`} />
                    )}
                  </td>
                  <td title={event.createdAt}>
                    {relativeTime(event.createdAt)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {page.nextCursor && (
        <p className="pager">
          <Link href={nextPageHref('/events', { type }, page.nextCursor)}>
            Older events →
          </Link>
        </p>
      )}
    </>
  );
});
