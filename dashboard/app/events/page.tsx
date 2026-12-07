import Link from 'next/link';
import { Badge } from '@/components/Badge';
import { api } from '@/lib/api';
import { relativeTime } from '@/lib/format';

export const dynamic = 'force-dynamic';

export default async function EventsPage({
  searchParams,
}: {
  searchParams: Promise<{ type?: string; cursor?: string }>;
}) {
  const { type, cursor } = await searchParams;
  const page = await api.listEvents({ eventType: type || undefined, cursor });

  return (
    <>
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
        </form>
      </div>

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
          <Link
            href={`/events?${new URLSearchParams({ ...(type ? { type } : {}), cursor: page.nextCursor })}`}
          >
            Older events →
          </Link>
        </p>
      )}
    </>
  );
}
