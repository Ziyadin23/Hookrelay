import type { Metadata } from 'next';
import { DeliveryChart } from '@/components/DeliveryChart';
import { FailingEndpoints } from '@/components/FailingEndpoints';
import { PageLink } from '@/components/PageLink';
import { RefreshEveryMinute } from '@/components/RefreshEveryMinute';
import { withApiProblem } from '@/components/withApiProblem';
import { api } from '@/lib/api';
import { count, shareDelivered, utcClock } from '@/lib/format';
import type { SearchParams } from '@/lib/list-params';
import { orTooSlow } from '@/lib/load';
import {
  latencyWords,
  overviewAnswer,
  parseRange,
  rangeHref,
  RANGES,
  type Range,
} from '@/lib/overview';
import type { Stats } from '@/lib/types';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Overview · Hookrelay' };

/** Is everything being delivered? If not, what needs me? */
export default withApiProblem(async function OverviewPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const range = parseRange((await searchParams).hours);
  const stats = await orTooSlow(api.getStats(range.hours));
  // No numbers then: neither old ones nor zeros.
  if (!stats) return <CountingTooSlow range={range} />;

  const { succeeded, failed, pending } = stats.totals;
  const nothingSent = succeeded + failed + pending === 0;
  const nothingWrong =
    stats.failingEndpointCount === 0 && stats.waitingSince === null;
  // Only then is it worth asking whether there is anything to send to.
  if (nothingSent && nothingWrong && !(await hasEndpoints())) {
    return <FirstStep />;
  }

  const answer = overviewAnswer(stats, range);
  const [heading, ...rest] = answer.statements;
  const now = new Date();

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className={`answer answer-${answer.tone}`}>{heading.text}</h1>
          {heading.hint && <p className="muted">{heading.hint}</p>}
          {rest.map(({ text, hint }) => (
            <p key={text} className="answer-more">
              {text}
              {hint && <span className="muted"> {hint}</span>}
            </p>
          ))}
          <RefreshEveryMinute>
            As of {utcClock(stats.to, now)}.
            {/* Hidden without JavaScript, when nothing would update. */}
            <span className="needs-script"> Updates every minute.</span>
          </RefreshEveryMinute>
        </div>
        <RangeLinks current={range} />
      </div>

      {stats.failingEndpoints.length > 0 && (
        <FailingEndpoints
          endpoints={stats.failingEndpoints}
          total={stats.failingEndpointCount}
          now={now}
        />
      )}

      {nothingSent ? (
        <p className="empty">
          Deliveries of your events show up here. Test events are not counted.
        </p>
      ) : (
        <>
          <Numbers stats={stats} range={range} />
          <DeliveryChart stats={stats} />
        </>
      )}
    </>
  );
});

async function hasEndpoints(): Promise<boolean> {
  return (await api.listEndpoints()).data.length > 0;
}

function RangeLinks({ current }: { current: Range }) {
  return (
    <nav className="tabs" aria-label="Time range">
      {RANGES.map((range) => (
        <PageLink
          key={range.hours}
          aria-current={range === current ? 'page' : undefined}
          href={rangeHref(range)}
        >
          {range.label}
        </PageLink>
      ))}
    </nav>
  );
}

function Numbers({ stats, range }: { stats: Stats; range: Range }) {
  const { succeeded, failed, pending } = stats.totals;
  const share = shareDelivered(succeeded, failed);
  return (
    <section className="panel" aria-labelledby="numbers-title">
      <h2 id="numbers-title">In the {range.span}</h2>
      <dl className="numbers">
        <div>
          <dt>Delivered</dt>
          <dd>{count(succeeded)}</dd>
        </div>
        <div>
          <dt>Failed</dt>
          <dd>{count(failed)}</dd>
        </div>
        <div>
          <dt>Waiting</dt>
          <dd>{count(pending)}</dd>
        </div>
        {share && (
          <div>
            <dt>Success rate</dt>
            <dd>
              {share}
              <span>of finished deliveries</span>
            </dd>
          </div>
        )}
      </dl>
      {stats.latencyMs && (
        <p className="muted">{latencyWords(stats.latencyMs)}</p>
      )}
    </section>
  );
}

/** For an application without a single endpoint: what to do first. */
function FirstStep() {
  return (
    <section className="panel">
      <h1>No endpoints yet.</h1>
      <p>
        An endpoint is where Hookrelay delivers your events: a URL of yours, or
        a Telegram chat.
      </p>
      <p>
        <PageLink href="/endpoints/new" className="button button-primary">
          Create your first endpoint
        </PageLink>
      </p>
    </section>
  );
}

function CountingTooSlow({ range }: { range: Range }) {
  const shorter = RANGES[RANGES.indexOf(range) - 1];
  return (
    <section className="panel error-panel">
      <h1>Counting took too long.</h1>
      <p>
        The API gave up counting the deliveries of the {range.span}, so there
        are no numbers to show.
      </p>
      {shorter && (
        <p>
          <PageLink href={rangeHref(shorter)} className="button button-primary">
            {`Show the ${shorter.span}`}
          </PageLink>
        </p>
      )}
      <RefreshEveryMinute>
        <span className="needs-script">This page asks again every minute.</span>
      </RefreshEveryMinute>
    </section>
  );
}
