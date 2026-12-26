import { TableScroll } from '@/components/TableScroll';
import { CHART_HEIGHT, stackedBars, timeLabels, type Kind } from '@/lib/chart';
import { count, utcClock } from '@/lib/format';
import { bucketLength } from '@/lib/overview';
import type { Stats, StatsBucket } from '@/lib/types';

/** From the bottom of a bar, as in the legend. */
const SERIES: { kind: Kind; name: string }[] = [
  { kind: 'succeeded', name: 'Delivered' },
  { kind: 'pending', name: 'Waiting' },
  { kind: 'failed', name: 'Failed' },
];

/** Failed bars are striped too, so that they don't rest on colour alone. */
const fillOf = (kind: Kind) =>
  kind === 'failed' ? 'url(#failed-stripes)' : undefined;

/**
 * Deliveries over time as stacked bars, drawn on the server: it needs no
 * JavaScript. The picture is hidden from screen readers, which get the table.
 */
export function DeliveryChart({ stats }: { stats: Stats }) {
  const { buckets, bucketMinutes } = stats;
  const now = new Date(stats.to);
  const { bars, ticks } = stackedBars(buckets);
  const starts = buckets.map((bucket) => bucket.start);
  const labels = timeLabels(starts, bucketMinutes);
  // The widest number on the scale sets its width.
  const scaleWidth = `${count(ticks[ticks.length - 1].value).length}ch`;

  /** "14:00 UTC: 1,204 delivered, 0 waiting, 3 failed", the mouse's tooltip. */
  const describe = (bucket: StatsBucket) =>
    `${utcClock(bucket.start, now)}: ${SERIES.map(
      ({ kind, name }) => `${count(bucket[kind])} ${name.toLowerCase()}`,
    ).join(', ')}`;

  return (
    <section className="panel" aria-labelledby="chart-title">
      <h2 id="chart-title">Deliveries over time</h2>

      <div aria-hidden="true">
        <ul className="legend">
          {SERIES.map(({ kind, name }) => (
            <li key={kind}>
              <svg width="12" height="12">
                <rect
                  className={`bar-${kind}`}
                  fill={fillOf(kind)}
                  width="12"
                  height="12"
                />
              </svg>
              {name}
            </li>
          ))}
        </ul>

        <div className="chart">
          <div className="chart-scale" style={{ width: scaleWidth }}>
            {ticks.map(({ value, y }) => (
              <span key={value} style={{ top: y }}>
                {count(value)}
              </span>
            ))}
          </div>
          <svg className="chart-plot" width="100%" height={CHART_HEIGHT}>
            <defs>
              <pattern
                id="failed-stripes"
                width="5"
                height="5"
                patternUnits="userSpaceOnUse"
                patternTransform="rotate(45)"
              >
                <rect className="stripes-base" width="5" height="5" />
                <rect className="stripes-line" width="1.5" height="5" />
              </pattern>
            </defs>
            {ticks.map(({ value, y }) => (
              <line
                key={value}
                className="chart-grid"
                x1="0"
                x2="100%"
                y1={y}
                y2={y}
              />
            ))}
            {bars.map((bar, i) => (
              <g key={buckets[i].start}>
                <title>{describe(buckets[i])}</title>
                {/* The whole time slot shows the tooltip, not just the bar. */}
                <rect
                  fill="transparent"
                  x={`${(i * 100) / bars.length}%`}
                  width={`${100 / bars.length}%`}
                  height={CHART_HEIGHT}
                />
                {bar.segments.map(({ kind, y, height }) => (
                  <rect
                    key={kind}
                    className={`bar-${kind}`}
                    fill={fillOf(kind)}
                    x={`${bar.x}%`}
                    width={`${bar.width}%`}
                    y={y}
                    height={height}
                  />
                ))}
              </g>
            ))}
          </svg>
          <div className={`chart-times${labels.length > 5 ? ' crowded' : ''}`}>
            {labels.map(({ index, text }) => (
              <span
                key={index}
                style={{ left: `${bars[index].x + bars[index].width / 2}%` }}
              >
                {text}
              </span>
            ))}
          </div>
        </div>
      </div>

      <p className="muted small">
        Each bar is {bucketLength(bucketMinutes)}. Times are UTC.
      </p>
      <details>
        <summary>Show as a table</summary>
        <TableScroll label="Deliveries over time">
          <table className="chart-table">
            <thead>
              <tr>
                <th>From</th>
                {SERIES.map(({ kind, name }) => (
                  <th key={kind}>{name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {buckets.map((bucket) => (
                <tr key={bucket.start}>
                  <td>{utcClock(bucket.start, now)}</td>
                  {SERIES.map(({ kind }) => (
                    <td key={kind}>{count(bucket[kind])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      </details>
    </section>
  );
}
