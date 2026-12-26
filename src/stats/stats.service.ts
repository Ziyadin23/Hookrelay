import {
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isDbTimeoutError } from '../delivery/db-timeout.js';
import { MANUAL_DISABLE_REASON } from '../endpoints/endpoints.service.js';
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

/**
 * How many statistics one API process computes at the same time; one more is
 * refused. A bulkhead (the walls that keep one flooded compartment from sinking
 * a ship): each computation holds one of the process's 10 database connections
 * for as long as it takes, so without a limit ten of them at once leave none
 * for ingestion, which then answers 500.
 */
export const STATS_AT_ONCE = 3;

/** How many failing endpoints are listed; the two counts cover all of them. */
const LIST_LIMIT = 10;

/** An endpoint with something wrong. Never its secret or bot token. */
interface FailingEndpoint {
  id: string;
  type: EndpointType;
  url: string | null;
  telegramChatId: string | null;
  description: string | null;
  enabled: boolean;
  disabledReason: string | null;
  disabledAt: Date | null;
  deadLetters: number;
  retrying: number;
  lastError: string | null;
  lastFailedAt: Date | null;
}

@Injectable()
export class StatsService {
  /** Computations running now, in this process. */
  private running = 0;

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
    // Refused at once, not queued: a queue would only grow under the same load.
    if (this.running >= STATS_AT_ONCE) {
      throw new ServiceUnavailableException(
        'Too many statistics are being computed; try again in a moment',
      );
    }
    this.running += 1;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // As in the retention purge: set_config(..., true) is SET LOCAL, so
          // Postgres cancels any statement of this transaction that runs longer
          // and the limit ends with it. A client-side timeout alone would leave
          // the query running.
          //
          // And no JIT compiling, which costs these queries more than it saves:
          // 200 ms for one of 5 ms, and 1.6 s as soon as Postgres expects a
          // query to be big enough to optimise the code too.
          await tx.$executeRaw`
            SELECT set_config('statement_timeout', ${String(this.statementTimeoutMs)}, true),
                   set_config('jit', 'off', true)`;
          // These two first: they need nested loops, switched off below.
          const waitingSince = await this.waitingSince(tx, applicationId);
          const failing = await this.failingEndpoints(
            tx,
            applicationId,
            window,
          );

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
            waitingSince,
            bucketMinutes: window.bucketMinutes,
            buckets,
            ...failing,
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
    } finally {
      this.running -= 1;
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
             count(*) FILTER (WHERE d.status = 'PENDING')::int AS pending,
             count(*) FILTER (WHERE d.status = 'PENDING' AND d.attempt_count > 0)::int AS retrying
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
   * When the oldest delivery that was never tried was created, however long ago.
   * If that is long, the worker is probably not running, or a rate limit is too
   * low. Test sends aside.
   */
  private async waitingSince(
    tx: Prisma.TransactionClient,
    applicationId: string,
  ): Promise<Date | null> {
    // For each endpoint, its waiting deliveries through the index, oldest
    // first, up to the first one without an attempt.
    const [row] = await tx.$queryRaw<{ waitingSince: Date | null }[]>`
      SELECT min(oldest.created_at) AS "waitingSince"
      FROM endpoints e
      CROSS JOIN LATERAL (
        SELECT d.created_at
        FROM deliveries d
        JOIN events ev ON ev.id = d.event_id AND NOT ev.is_test
        WHERE d.endpoint_id = e.id AND d.status = 'PENDING' AND d.attempt_count = 0
        ORDER BY d.created_at
        LIMIT 1) oldest
      WHERE e.application_id = ${applicationId}`;
    return row.waitingSince;
  }

  /**
   * The endpoints with something wrong: dead letters nobody has dealt with,
   * deliveries being retried, or disabled by Hookrelay. Those that need a person
   * (the first and the last of these) come first.
   *
   * A dead letter is dealt with when a later delivery of the same event to the
   * same endpoint exists (what `hasNewerDelivery` means), e.g. a replay.
   */
  private async failingEndpoints(
    tx: Prisma.TransactionClient,
    applicationId: string,
    window: StatsWindow,
  ) {
    const order = Prisma.sql`
      ORDER BY ("deadLetters" > 0 OR "byHookrelay") DESC, "deadLetters" DESC,
               retrying DESC, "disabledAt" DESC NULLS LAST, id`;
    // `dead` is joined to the endpoints, `retries` takes their IDs as an array,
    // and it is worth the difference. This whole statement, with a million
    // deliveries and 1,000 endpoints: 1.7 s as written; with the array for both
    // 3 s, as `dead` then gets no parallel workers; with the join for both 2 to
    // 3 s, as Postgres then hashes every event there is to find the retries.
    // With 10 endpoints all three take under 0.2 s.
    //
    // `|| ''` in the check for a newer delivery is on purpose: it rules out the
    // endpoint's index there. Given the choice, Postgres has picked it and read
    // everything the endpoint has, once per dead letter (28 s instead of 0.1 s
    // in a measurement). Found by its event, a delivery has few neighbours: one
    // per endpoint the event went to, plus replays.
    //
    // The error is looked up only for the listed endpoints, from the last
    // attempt of their newest dead letter and newest retry that were sent. Not
    // from `last_error`: a delivery given up on because its endpoint was
    // disabled says just that there.
    const rows = await tx.$queryRaw<
      (FailingEndpoint & { total: number; needsAttention: number })[]
    >`
      WITH dead AS (
        SELECT d.endpoint_id, count(*)::int AS n,
               max(d.created_at) FILTER (WHERE d.attempt_count > 0) AS newest_sent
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
        GROUP BY d.endpoint_id
      ), retries AS (
        SELECT d.endpoint_id, count(*)::int AS n, max(d.created_at) AS newest_sent
        FROM deliveries d
        JOIN events ev ON ev.id = d.event_id AND NOT ev.is_test
        WHERE ${ofApplication(applicationId)}
          AND ${createdIn(window)}
          AND d.status = 'PENDING' AND d.attempt_count > 0
        GROUP BY d.endpoint_id
      ), every_endpoint AS (
        SELECT e.id, e.type, e.url, e.telegram_chat_id AS "telegramChatId",
               e.description, e.enabled,
               e.disabled_reason AS "disabledReason", e.disabled_at AS "disabledAt",
               coalesce(dead.n, 0) AS "deadLetters",
               coalesce(retries.n, 0) AS retrying,
               coalesce(NOT e.enabled AND e.disabled_reason <> ${MANUAL_DISABLE_REASON}, false) AS "byHookrelay",
               dead.newest_sent AS dead_at, retries.newest_sent AS retry_at
        FROM endpoints e
        LEFT JOIN dead ON dead.endpoint_id = e.id
        LEFT JOIN retries ON retries.endpoint_id = e.id
        WHERE e.application_id = ${applicationId}
      ), listed AS (
        SELECT *, count(*) OVER ()::int AS total,
               count(*) FILTER (WHERE "deadLetters" > 0 OR "byHookrelay") OVER ()::int AS "needsAttention"
        FROM every_endpoint
        WHERE "deadLetters" > 0 OR retrying > 0 OR "byHookrelay"
        ${order}
        LIMIT ${LIST_LIMIT}
      )
      SELECT id, type, url, "telegramChatId", description, enabled,
             "disabledReason", "disabledAt", "deadLetters", retrying,
             failure."lastError", failure."lastFailedAt",
             total, "needsAttention"
      FROM listed
      LEFT JOIN LATERAL (
        -- The same words as last_error has after an attempt.
        SELECT coalesce(a.error, 'HTTP ' || a.status_code) AS "lastError",
               a.created_at AS "lastFailedAt"
        FROM (
          SELECT d.id, d.attempt_count FROM deliveries d
          WHERE d.endpoint_id = listed.id AND d.status = 'FAILED'
            AND d.created_at = listed.dead_at AND d.attempt_count > 0
          UNION ALL
          SELECT d.id, d.attempt_count FROM deliveries d
          WHERE d.endpoint_id = listed.id AND d.status = 'PENDING'
            AND d.created_at = listed.retry_at AND d.attempt_count > 0
        ) sent
        JOIN delivery_attempts a
          ON a.delivery_id = sent.id AND a.attempt_number = sent.attempt_count
        ORDER BY a.created_at DESC
        LIMIT 1
      ) failure ON true
      ${order}`;
    return {
      failingEndpoints: rows.map(
        ({ total: _total, needsAttention: _needs, ...endpoint }) => endpoint,
      ),
      failingEndpointCount: rows[0]?.total ?? 0,
      needsAttentionCount: rows[0]?.needsAttention ?? 0,
    };
  }
}

/** `d` was created in the window. */
function createdIn({ from, to }: StatsWindow): Prisma.Sql {
  return Prisma.sql`d.created_at BETWEEN ${from}::timestamp AND ${to}::timestamp`;
}

/**
 * `d` is one of the application's: deliveries have no application_id, so through
 * its endpoints. As one array and not a join: an event's deliveries lie next to
 * each other in the table, and the join reads those pages again for every
 * endpoint (2 to 3 times slower with a million deliveries).
 */
function ofApplication(applicationId: string): Prisma.Sql {
  return Prisma.sql`d.endpoint_id = ANY(ARRAY(
    SELECT id FROM endpoints WHERE application_id = ${applicationId}))`;
}

/**
 * FROM and WHERE for the counts and the latency: the application's deliveries of
 * the window, without test sends. Those are really delivered, but pressing "Send
 * test event" must not make the overview say that something is wrong. Test
 * events are found by their type first, which the index on (application_id,
 * event_type) makes cheap; `is_test` then decides, because anyone may send an
 * event of that type. NOT EXISTS and not NOT IN: Postgres compares every
 * delivery with a NOT IN list one by one as soon as it expects the list not to
 * fit in work_mem.
 */
function ownDeliveries(applicationId: string, window: StatsWindow): Prisma.Sql {
  return Prisma.sql`
    FROM deliveries d
    WHERE ${ofApplication(applicationId)}
      AND ${createdIn(window)}
      AND NOT EXISTS (
        SELECT 1 FROM events t
        WHERE t.id = d.event_id
          AND t.application_id = ${applicationId}
          AND t.event_type = ${TEST_EVENT_TYPE} AND t.is_test)`;
}
