/**
 * The geometry of the overview's chart: deliveries over time as stacked bars.
 * Pure, so that node --test can try the awkward cases.
 */
import { utcDay } from './format.ts';
import type { StatsCounts } from './types.ts';

// Across, positions are percentages of the plot's width; down, real pixels. So
// the SVG needs no viewBox, nothing in it is stretched, and it needs no
// JavaScript to fit the page. Text is not in it, so it never shrinks.
export const CHART_HEIGHT = 160;
/** Of the plot's width, about 24px on a wide screen. */
const MAX_BAR_WIDTH = 2.2;
const BAR_SHARE = 0.7; // of the room each time slot has
/** Between the parts of a bar, so they are apart even without colour. */
const GAP = 2;
/** The least a part takes, gap included, so that 3px of it show. */
const MIN_PART = 5;

export type Kind = 'succeeded' | 'pending' | 'failed';
/** From the bottom of a bar. Failures on top, where they stand out. */
const STACK: Kind[] = ['succeeded', 'pending', 'failed'];

export interface Segment {
  kind: Kind;
  y: number;
  height: number;
}

export interface Bar {
  x: number;
  width: number;
  /** From the baseline up; empty when nothing was created then. */
  segments: Segment[];
}

export interface Chart {
  bars: Bar[];
  ticks: { value: number; y: number }[];
}

/** The axis ends at 1, 2, 5 or 10 times a power of ten: the first that holds `max`. */
export function niceTop(max: number): number {
  let power = 1;
  while (power * 10 < max) power *= 10;
  return [1, 2, 5, 10].map((n) => n * power).find((n) => n >= max)!;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

export function stackedBars(buckets: Pick<StatsCounts, Kind>[]): Chart {
  const top = niceTop(
    Math.max(0, ...buckets.map((b) => b.succeeded + b.pending + b.failed)),
  );
  const slot = 100 / buckets.length;
  const width = Math.min(MAX_BAR_WIDTH, slot * BAR_SHARE);

  const bars = buckets.map((bucket, i) => ({
    x: round(i * slot + (slot - width) / 2),
    width: round(width),
    segments: stack(bucket, CHART_HEIGHT / top),
  }));
  // Half of an odd top would be half a delivery.
  const values = top % 2 === 0 ? [0, top / 2, top] : [0, top];
  const ticks = values.map((value) => ({
    value,
    y: round(CHART_HEIGHT - (value / top) * CHART_HEIGHT),
  }));
  return { bars, ticks };
}

/** One bar's parts, `scale` being the pixels per delivery. */
function stack(counts: Pick<StatsCounts, Kind>, scale: number): Segment[] {
  const parts = STACK.filter((kind) => counts[kind] > 0).map((kind) => ({
    kind,
    height: counts[kind] * scale,
  }));
  // A part too small to see gets the minimum. The pixels come from the biggest
  // part, so that the bar's height still says how many there were.
  for (const part of parts) {
    if (part.height >= MIN_PART) continue;
    const missing = MIN_PART - part.height;
    part.height = MIN_PART;
    const biggest = parts.reduce((a, b) => (b.height > a.height ? b : a));
    if (biggest.height - missing >= MIN_PART) biggest.height -= missing;
  }

  let base = CHART_HEIGHT;
  return parts.map(({ kind, height }, i) => {
    base -= height;
    const gap = i === 0 ? 0 : GAP; // taken from the lower end of the part
    return { kind, y: round(base), height: round(height - gap) };
  });
}

/**
 * Which bars get a time under them: round UTC times, a handful whatever the
 * range (each quarter hour, every 6 hours, or each day).
 */
export function timeLabels(starts: string[], bucketMinutes: number) {
  const every = bucketMinutes < 60 ? 15 : bucketMinutes < 360 ? 360 : 1440;
  return starts.flatMap((start, index) => {
    const at = new Date(start);
    const minute = at.getUTCHours() * 60 + at.getUTCMinutes();
    if (minute % every !== 0) return [];
    const text = every < 1440 ? start.slice(11, 16) : utcDay(at);
    return [{ index, text }];
  });
}
