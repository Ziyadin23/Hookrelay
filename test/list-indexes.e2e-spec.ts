import { createTestApp, TestContext } from './helpers/test-app.js';

/**
 * The list endpoints page with `ORDER BY created_at DESC, id DESC LIMIT n`.
 * Each of these indexes lets Postgres read one page straight from the index,
 * in order, without walking the rows it filters out (see
 * docs/perf/list-filter-indexes.md). They are easy to drop by accident in a
 * schema clean-up, so this test names them.
 */
const LIST_INDEXES = [
  {
    serves: 'GET /v1/events?eventType=',
    table: 'events',
    name: 'events_application_id_event_type_created_at_id_idx',
    columns: 'application_id, event_type, created_at, id',
  },
  {
    serves: 'GET /v1/endpoints/:id/deliveries?status=',
    table: 'deliveries',
    name: 'deliveries_endpoint_id_status_created_at_id_idx',
    columns: 'endpoint_id, status, created_at, id',
  },
  {
    serves: 'GET /v1/applications',
    table: 'applications',
    name: 'applications_created_at_id_idx',
    columns: 'created_at, id',
  },
];

describe('List filter indexes', () => {
  let ctx: TestContext;
  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(() => ctx.app.close());

  it.each(LIST_INDEXES)(
    '$table has $name for $serves',
    async ({ table, name, columns }) => {
      const rows = await ctx.prisma.$queryRaw<{ indexdef: string }[]>`
        SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = ${table} AND indexname = ${name}`;

      expect(rows).toHaveLength(1);
      // The column order is the point: equality columns first, then the sort columns.
      expect(rows[0].indexdef).toContain(`(${columns})`);
    },
  );
});
