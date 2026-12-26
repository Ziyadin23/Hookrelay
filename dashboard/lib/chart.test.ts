import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CHART_HEIGHT, niceTop, stackedBars, timeLabels } from './chart.ts';

const bucket = (succeeded = 0, pending = 0, failed = 0) => ({
  succeeded,
  pending,
  failed,
});

/** Where the highest segment of a bar ends; the baseline if it has none. */
const topOf = (segments: { y: number }[]) => segments.at(-1)?.y ?? CHART_HEIGHT;

describe('niceTop', () => {
  it('rounds up to 1, 2 or 5 times a power of ten', () => {
    const tops = [0, 1, 2, 3, 7, 10, 11, 1234, 999_999].map((n) => niceTop(n));
    assert.deepEqual(tops, [1, 1, 2, 5, 10, 10, 20, 2000, 1_000_000]);
  });
});

describe('stackedBars', () => {
  it('draws nothing when there is nothing, with an axis still', () => {
    const { bars, ticks } = stackedBars([bucket(), bucket(), bucket()]);
    assert.deepEqual(
      bars.map((b) => b.segments),
      [[], [], []],
    );
    assert.deepEqual(ticks, [
      { value: 0, y: CHART_HEIGHT },
      { value: 1, y: 0 },
    ]);
  });

  it('stacks delivered, waiting and failed from zero, with 2px between', () => {
    const [bar] = stackedBars([bucket(50, 30, 20)]).bars;
    assert.deepEqual(bar.segments, [
      { kind: 'succeeded', y: 80, height: 80 },
      { kind: 'pending', y: 32, height: 46 },
      { kind: 'failed', y: 0, height: 30 },
    ]);
  });

  it('puts the ticks at zero, half and a round top', () => {
    const { ticks } = stackedBars([bucket(31)]);
    assert.deepEqual(ticks, [
      { value: 0, y: CHART_HEIGHT },
      { value: 25, y: CHART_HEIGHT / 2 },
      { value: 50, y: 0 },
    ]);
  });

  // Half a delivery is no tick.
  it('leaves the middle tick out when it is not a whole number', () => {
    const { ticks } = stackedBars([bucket(4)]);
    assert.deepEqual(
      ticks.map((t) => t.value),
      [0, 5],
    );
  });

  it('keeps tiny bars visible next to a huge one', () => {
    const { bars } = stackedBars([bucket(10_000), bucket(1), bucket(0, 0, 1)]);
    const [huge, one, failure] = bars;
    assert.equal(topOf(huge.segments), 0);
    for (const bar of [one, failure]) {
      assert.equal(bar.segments.length, 1);
      assert.equal(bar.segments[0].height, 5);
      assert.equal(topOf(bar.segments), CHART_HEIGHT - 5);
    }
  });

  // One failure in ten thousand must not disappear. The pixels it needs come
  // from the biggest part, so the bar's height still says how many.
  it('gives a failed share too small to see a minimum height', () => {
    const [bar] = stackedBars([bucket(9_999, 0, 1)]).bars;
    const [delivered, failed] = bar.segments;
    assert.equal(failed.height, 3);
    assert.equal(topOf(bar.segments), 0);
    assert.equal(delivered.height, CHART_HEIGHT - 5);
  });

  it('shows every part of a tiny bar', () => {
    const [, tiny] = stackedBars([bucket(10_000), bucket(1, 1, 1)]).bars;
    assert.deepEqual(
      tiny.segments.map((s) => s.height),
      [5, 3, 3],
    );
  });

  for (const n of [1, 13, 37]) {
    it(`fits ${n} bars side by side, each at most 2.2% of the plot`, () => {
      const { bars } = stackedBars(Array.from({ length: n }, () => bucket(1)));
      assert.equal(bars.length, n);
      for (const [i, bar] of bars.entries()) {
        assert.ok(bar.width > 0 && bar.width <= 2.2, `width ${bar.width}`);
        const previousEnd = i ? bars[i - 1].x + bars[i - 1].width : 0;
        assert.ok(bar.x >= previousEnd, `bar ${i} is after the one before`);
        assert.ok(i === 0 || bar.x > previousEnd, `bar ${i} leaves a gap`);
        assert.ok(bar.x + bar.width <= 100, `bar ${i} fits`);
      }
    });
  }
});

describe('timeLabels', () => {
  const starts = (from: string, minutes: number, n: number) =>
    Array.from({ length: n }, (_, i) =>
      new Date(Date.parse(from) + i * minutes * 60_000).toISOString(),
    );

  it('marks each quarter hour of an hour', () => {
    const labels = timeLabels(starts('2026-12-26T13:30:00Z', 5, 13), 5);
    assert.deepEqual(labels, [
      { index: 0, text: '13:30' },
      { index: 3, text: '13:45' },
      { index: 6, text: '14:00' },
      { index: 9, text: '14:15' },
      { index: 12, text: '14:30' },
    ]);
  });

  it('marks every sixth hour of a day', () => {
    const labels = timeLabels(starts('2026-12-25T14:00:00Z', 60, 25), 60);
    assert.deepEqual(
      labels.map((l) => l.text),
      ['18:00', '00:00', '06:00', '12:00'],
    );
  });

  it('marks each day of a week, by its date', () => {
    const labels = timeLabels(starts('2026-12-19T12:00:00Z', 360, 29), 360);
    assert.deepEqual(
      labels.map((l) => l.text),
      ['20 Dec', '21 Dec', '22 Dec', '23 Dec', '24 Dec', '25 Dec', '26 Dec'],
    );
  });
});
