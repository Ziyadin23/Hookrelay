import { PageLink } from '@/components/PageLink';
import { Badge } from '@/components/Badge';
import { InvalidListParams } from '@/components/InvalidListParams';
import { RelativeTime } from '@/components/Time';
import { TableScroll } from '@/components/TableScroll';
import { withApiProblem } from '@/components/withApiProblem';
import { api } from '@/lib/api';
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
        <label htmlFor="event-type" className="visually-hidden">
          Event type (exact match)
        </label>
        <input
          id="event-type"
          name="type"
          defaultValue={type}
          placeholder="Exact type, e.g. order.paid"
          aria-invalid={typeInvalid || undefined}
          aria-describedby={typeInvalid ? 'event-type-error' : undefined}
        />
        <button type="submit" className="button button-secondary">
          Filter
        </button>
        {type && <PageLink href="/events">Clear</PageLink>}
        {typeInvalid && (
          <span id="event-type-error" className="error-text">
            Invalid event type
          </span>
        )}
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
        <TableScroll label="Events">
          <table>
            <thead>
              <tr>
                <th>Type</th>
                <th>Event ID</th>
                <th>Deliveries (including replays)</th>
                <th>Received</th>
              </tr>
            </thead>
            <tbody>
              {page.data.map((event) => {
                const { PENDING, SUCCEEDED, FAILED } = event.deliveryCounts;
                return (
                  <tr key={event.id}>
                    <td>
                      <PageLink href={`/events/${event.id}`} className="strong">
                        {event.eventType}
                      </PageLink>
                      {event.isTest && <span className="tag">test</span>}
                    </td>
                    <td className="mono">{event.id}</td>
                    <td>
                      {/* The flex box is inside the cell: a `td` with
                          `display: flex` is no table cell any more. */}
                      <div className="badges">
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
                      </div>
                    </td>
                    <td>
                      <RelativeTime iso={event.createdAt} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScroll>
      )}

      {page.nextCursor && (
        <p className="pager">
          <PageLink href={nextPageHref('/events', { type }, page.nextCursor)}>
            Older events →
          </PageLink>
        </p>
      )}
    </>
  );
});
