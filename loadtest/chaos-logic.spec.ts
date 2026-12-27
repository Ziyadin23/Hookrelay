import { compare, isRefused, PARTS, planKills } from './chaos-logic.ts';

const LOAD_MS = 60_000;

describe('planKills', () => {
  it('gives the same kills for the same seed, and others for another', () => {
    expect(planKills(7, LOAD_MS)).toEqual(planKills(7, LOAD_MS));
    expect(planKills(8, LOAD_MS)).not.toEqual(planKills(7, LOAD_MS));
  });

  it('kills every part at least once, whatever the seed', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const killed = new Set(planKills(seed, LOAD_MS).map((k) => k.part));
      expect(killed).toEqual(new Set(PARTS));
    }
  });

  it('has each part back before it kills the next one, and all of it within the load', () => {
    for (let seed = 1; seed <= 200; seed++) {
      let backAt = 0;
      for (const { atMs, downMs } of planKills(seed, LOAD_MS)) {
        expect(atMs).toBeGreaterThan(backAt);
        backAt = atMs + downMs;
      }
      expect(backAt).toBeLessThan(LOAD_MS);
    }
  });
});

describe('isRefused', () => {
  const picks = (seed: number) =>
    Array.from({ length: 10_000 }, (_, n) => isRefused(seed, n));

  it('picks about one event in twenty', () => {
    const refused = picks(42).filter(Boolean).length;
    expect(refused).toBeGreaterThan(400);
    expect(refused).toBeLessThan(600);
  });

  it('picks the same events for the same seed, and others for another', () => {
    expect(picks(42)).toEqual(picks(42));
    expect(picks(43)).not.toEqual(picks(42));
  });
});

describe('compare', () => {
  it('counts what was accepted and never arrived as lost', () => {
    const received = new Map([
      ['a', { times: 1, afterMs: 10 }],
      ['c', { times: 3, afterMs: 500 }],
    ]);

    expect(compare(new Set(['a', 'b', 'c']), received)).toEqual({
      delivered: 2,
      lost: ['b'],
      moreThanOnce: 1,
      longestMs: 500,
    });
  });

  it('is all zero when nothing was accepted', () => {
    expect(compare(new Set(), new Map())).toEqual({
      delivered: 0,
      lost: [],
      moreThanOnce: 0,
      longestMs: 0,
    });
  });
});
