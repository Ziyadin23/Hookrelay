import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { ApiProblem } from '@/components/ApiProblem';
import { DeliveryChart } from '@/components/DeliveryChart';
import { FailingEndpoints } from '@/components/FailingEndpoints';
import { KeepLastGood } from '@/components/KeepLastGood';
import { PageLink } from '@/components/PageLink';
import { RefreshEveryMinute } from '@/components/RefreshEveryMinute';
import { api, ApiError } from '@/lib/api';
import { count, shareDelivered, utcClock } from '@/lib/format';
import type { SearchParams } from '@/lib/list-params';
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
export default async function OverviewPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const range = parseRange((await searchParams).hours);
  let content: ReactNode;
  let problem: string | undefined;
  try {
    content = await overview(range);
  } catch (error) {
    // Only the API's refusals are shown here: redirect() passes.
    if (!(error instanceof ApiError)) throw error;
    problem = error.message;
    content = <NoNumbers range={range} error={error} />;
  }
  return (
    // Another range is another page: numbers aren't kept across ranges.
    <KeepLastGood key={range.hours} problem={problem}>
      {content}
    </KeepLastGood>
  );
}

async function overview(range: Range) {
  const stats = await api.getStats(range.hours);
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
          <RefreshEveryMinute asOf={utcClock(stats.to, now)} />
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
}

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

/** What there is to show when the API sent no numbers. It tries again. */
function NoNumbers({ range, error }: { range: Range; error: ApiError }) {
  // 503: the API counts, only not now. Anything else is as on every page.
  if (error.status !== 503) {
    return (
      <>
        <ApiProblem status={error.status} message={error.message} />
        <RefreshEveryMinute />
      </>
    );
  }
  // Only a count that took too long gets quicker with fewer hours; the API
  // then says "ask for fewer hours". The other reason is being too busy.
  const shorter = error.message.includes('fewer hours')
    ? RANGES[RANGES.indexOf(range) - 1]
    : undefined;
  return (
    <section className="panel error-panel">
      <h1>No numbers right now.</h1>
      <p>{error.message}</p>
      {shorter && (
        <p>
          <PageLink href={rangeHref(shorter)} className="button button-primary">
            {`Show the ${shorter.span}`}
          </PageLink>
        </p>
      )}
      <RefreshEveryMinute />
    </section>
  );
}
