import {
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isDbTimeoutError } from '../delivery/db-timeout.js';
import { TEST_EVENT_TYPE } from '../events/events.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { EndpointType } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  Bucket,
  fillBuckets,
  statsWindow,
  StatsWindow,
  sumCounts,
} from './buckets.js';

/**
 * The longest any one statement of the statistics may run in Postgres, in
 * milliseconds. A provider, so that a test can set it low.
 */
export const STATS_STATEMENT_TIMEOUT_MS = 'STATS_STATEMENT_TIMEOUT_MS';

/** How many endpoints each of the two "needs attention" lists shows. */
const LIST_LIMIT = 10;

/** Never the secret or the Telegram fields. */
const disabledEndpointSelect = {
  id: true,
  type: true,
  url: true,
  description: true,
  disabledReason: true,
  disabledAt: true,
} satisfies Prisma.EndpointSelect;

/** An endpoint with dead letters that nobody has dealt with. */
interface FailingEndpoint {
  id: string;
  type: EndpointType;
  url: string | null;
  description: string | null;
  enabled: boolean;
  deadLetters: number;
  lastFailedAt: Date;
  lastError: string | null;
}

@Injectable()
export class StatsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(STATS_STATEMENT_TIMEOUT_MS)
    private readonly statementTimeoutMs: number,
  ) {}

  /**
   * Computed from `deliveries` when asked: a summary table would add a write to
   * the delivery path. `now` is a parameter for tests.
   */
  async overview(applicationId: string, hours: number, now = new Date()) {
    const window = statsWindow(now, hours);
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // As in the retention purge: set_config(..., true) is SET LOCAL, so
          // Postgres cancels any statement of this transaction that runs longer
          // and the limit ends with it. A client-side timeout alone would leave
          // the query running.
          await tx.$executeRaw`
            SELECT set_config('statement_timeout', ${String(this.statementTimeoutMs)}, true)`;
          const failing = await this.failingEndpoints(
            tx,
            applicationId,
            window,
          );
          const disabled = await this.disabledEndpoints(tx, applicationId);

          // For the rest of the transaction: the two statements that read every
          // delivery of the window. Postgres can't tell how many that is (it
          // expected 24,000 where there were a million), so for "not a test
          // send" it may compare each delivery with each test event, one by
          // one. With 200,000 test events that doesn't finish in 20 s; told
          // not to loop, it hashes the test events and takes about 1 s.
          await tx.$executeRaw`SELECT set_config('enable_nestloop', 'off', true)`;
          const own = ownDeliveries(applicationId, window);
          const buckets = fillBuckets(
            window,
            await this.countByBucket(tx, own, window),
          );
          return {
            from: window.from,
            to: window.to,
            // The sum of the buckets, so the two can't disagree.
            totals: sumCounts(buckets),
            latencyMs: await this.latency(tx, own),
            bucketMinutes: window.bucketMinutes,
            buckets,
            ...failing,
            ...disabled,
          };
        },
        // Only a backstop: it must not fire before Postgres's own limit on
        // each of the few statements above.
        { timeout: 5 * this.statementTimeoutMs + 5_000 },
      );
    } catch (error) {
      if (isDbTimeoutError(error)) {
        throw new ServiceUnavailableException(
          'Counting the deliveries took too long; ask for fewer hours (a smaller ?hours=)',
        );
      }
      throw error;
    }
  }

  private countByBucket(
    tx: Prisma.TransactionClient,
    own: Prisma.Sql,
    { from, bucketMinutes }: StatsWindow,
  ): Promise<Bucket[]> {
    // date_bin (Postgres 14+) rounds each time down to a multiple of the bucket
    // size counted from `from`. The columns are UTC without a time zone, so the
    // session's time zone plays no part.
    return tx.$queryRaw<Bucket[]>`
      SELECT date_bin(make_interval(mins => ${bucketMinutes}::int), d.created_at, ${from}::timestamp) AS start,
             count(*) FILTER (WHERE d.status = 'SUCCEEDED')::int AS succeeded,
             count(*) FILTER (WHERE d.status = 'FAILED')::int AS failed,
             count(*) FILTER (WHERE d.status = 'PENDING')::int AS pending
      ${own}
      GROUP BY start`;
  }

  /** p50 and p95 of the time from creation to success, retries included. */
  private async latency(tx: Prisma.TransactionClient, own: Prisma.Sql) {
    // percentile_disc: the smallest time that at least that share of the
    // deliveries took no longer than (a time that was really measured).
    const [row] = await tx.$queryRaw<
      { p50: number | null; p95: number | null }[]
    >`
      SELECT extract(epoch FROM percentile_disc(0.5) WITHIN GROUP (ORDER BY d.completed_at - d.created_at))::float8 * 1000 AS p50,
             extract(epoch FROM percentile_disc(0.95) WITHIN GROUP (ORDER BY d.completed_at - d.created_at))::float8 * 1000 AS p95
      ${own} AND d.status = 'SUCCEEDED'`;
    // Both are null when nothing succeeded.
    if (row.p50 === null || row.p95 === null) return null;
    return { p50: Math.round(row.p50), p95: Math.round(row.p95) };
  }

  /**
   * The endpoints with dead letters nobody has dealt with, worst first: a FAILED
   * delivery counts unless a later delivery of the same event to the same
   * endpoint exists (what `hasNewerDelivery` means), e.g. a replay. Failed
   * test sends don't count.
   */
  private async failingEndpoints(
    tx: Prisma.TransactionClient,
    applicationId: string,
    window: StatsWindow,
  ) {
    // Joined to the endpoints, unlike ownDeliveries(): their columns are
    // needed, and with the join Postgres can use parallel workers here (twice
    // as fast with 1,000 endpoints). Test sends are skipped by joining the
    // event: dead letters are a small part of the deliveries, and an event
    // looked up by its primary key has no bad case.
    //
    // `|| ''` in the check for a newer delivery is on purpose: it rules out the
    // endpoint's index there. Given the choice, Postgres has picked it and read
    // everything the endpoint has, once per dead letter (28 s instead of 0.1 s
    // in a measurement). Found by its event, a delivery has few neighbours: one
    // per endpoint the event went to, plus replays.
    //
    // array_agg(... ORDER BY ...)[1] is the error of the latest failure.
    // count(*) OVER () counts the groups before LIMIT cuts them off.
    const rows = await tx.$queryRaw<(FailingEndpoint & { total: number })[]>`
      SELECT e.id, e.type, e.url, e.description, e.enabled,
             count(*)::int AS "deadLetters",
             max(d.completed_at) AS "lastFailedAt",
             (array_agg(d.last_error ORDER BY d.completed_at DESC, d.id DESC))[1] AS "lastError",
             count(*) OVER ()::int AS total
      FROM deliveries d
      JOIN endpoints e ON e.id = d.endpoint_id
      JOIN events ev ON ev.id = d.event_id AND NOT ev.is_test
      WHERE e.application_id = ${applicationId}
        AND ${createdIn(window)}
        AND d.status = 'FAILED'
        AND NOT EXISTS (
          SELECT 1 FROM deliveries newer
          WHERE newer.event_id = d.event_id
            AND newer.endpoint_id || '' = d.endpoint_id
            AND (newer.created_at, newer.id) > (d.created_at, d.id))
      GROUP BY e.id
      ORDER BY "deadLetters" DESC, "lastFailedAt" DESC, e.id
      LIMIT ${LIST_LIMIT}`;
    return {
      failingEndpoints: rows.map(({ total, ...endpoint }) => endpoint),
      failingEndpointCount: rows[0]?.total ?? 0,
    };
  }

  private async disabledEndpoints(
    tx: Prisma.TransactionClient,
    applicationId: string,
  ) {
    const where = { applicationId, enabled: false };
    return {
      disabledEndpoints: await tx.endpoint.findMany({
        where,
        select: disabledEndpointSelect,
        orderBy: [{ disabledAt: 'desc' }, { id: 'desc' }],
        take: LIST_LIMIT,
      }),
      disabledEndpointCount: await tx.endpoint.count({ where }),
    };
  }
}

/** `d` was created in the window. */
function createdIn({ from, to }: StatsWindow): Prisma.Sql {
  return Prisma.sql`d.created_at BETWEEN ${from}::timestamp AND ${to}::timestamp`;
}

/**
 * FROM and WHERE for the two statements that need nothing of the endpoints
 * themselves. Deliveries have no application_id, so they are found through the
 * application's endpoints, as one array and not a join: an event's deliveries
 * lie next to each other in the table, and the join reads those pages again for
 * every endpoint (2 to 3 times slower with a million deliveries).
 *
 * Without test sends. They are really delivered, but pressing "Send test event"
 * must not make the overview say that something is wrong. Test events are found
 * by their type first, which the index on (application_id, event_type) makes
 * cheap; `is_test` then decides, because anyone may send an event of that type.
 * NOT EXISTS and not NOT IN: Postgres compares every delivery with a NOT IN
 * list one by one as soon as it expects the list not to fit in work_mem.
 */
function ownDeliveries(applicationId: string, window: StatsWindow): Prisma.Sql {
  return Prisma.sql`
    FROM deliveries d
    WHERE d.endpoint_id = ANY(ARRAY(
        SELECT id FROM endpoints WHERE application_id = ${applicationId}))
      AND ${createdIn(window)}
      AND NOT EXISTS (
        SELECT 1 FROM events t
        WHERE t.id = d.event_id
          AND t.application_id = ${applicationId}
          AND t.event_type = ${TEST_EVENT_TYPE} AND t.is_test)`;
}
