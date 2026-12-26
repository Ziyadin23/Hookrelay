import Link from 'next/link';
import { RelativeTime } from '@/components/Time';
import { count, destination } from '@/lib/format';
import { placeToAct, whyFailing } from '@/lib/overview';
import type { FailingEndpoint } from '@/lib/types';

/** What is wrong: one row per endpoint, leading to where it can be dealt with. */
export function FailingEndpoints({
  endpoints,
  total,
  now,
}: {
  /** The ones the API sent: at most 10, those that need a person first. */
  endpoints: FailingEndpoint[];
  total: number;
  now: Date;
}) {
  return (
    <section className="panel" aria-labelledby="failing-title">
      <h2 id="failing-title">Failing endpoints</h2>
      <ul className="failing">
        {endpoints.map((endpoint) => (
          <li key={endpoint.id}>
            <Link href={placeToAct(endpoint)} className="strong">
              {destination(endpoint)}
            </Link>
            {endpoint.description && (
              <span className="muted"> {endpoint.description}</span>
            )}
            <div>{whyFailing(endpoint, now).join(' · ')}</div>
            {endpoint.lastError && (
              <div className="small error-text">
                Last error: {endpoint.lastError}
                {endpoint.lastFailedAt && (
                  <>
                    , <RelativeTime iso={endpoint.lastFailedAt} />
                  </>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
      {total > endpoints.length && (
        <p className="muted failing-more">
          {`And ${count(total - endpoints.length)} more. `}
          <Link href="/endpoints">All endpoints</Link>
        </p>
      )}
    </section>
  );
}
