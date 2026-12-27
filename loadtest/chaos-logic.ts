/**
 * The parts of the chaos run (chaos.ts) that are plain calculations: what the
 * seed decides, and what counts as lost. Unit tests are in chaos-logic.spec.ts.
 */
import { createHash } from 'node:crypto';

/** Everything the run kills: every process of Hookrelay, and what it needs. */
export const PARTS = [
  'api-1',
  'api-2',
  'worker-1',
  'worker-2',
  'postgres',
  'redis',
] as const;
export type Part = (typeof PARTS)[number];

export interface Kill {
  /** When, counted from the start of the load. */
  atMs: number;
  part: Part;
  /** How long it stays dead before it is started again. */
  downMs: number;
}

/** What the receiver knows about one event. */
export interface Received {
  /** How often it was answered 200. */
  times: number;
  /** From the event being stored to the first of those answers. */
  afterMs: number;
}

export interface Comparison {
  /** Accepted events that the receiver has. */
  delivered: number;
  /** Accepted events that the receiver never got: must be none. */
  lost: string[];
  /** At-least-once allows it. */
  moreThanOnce: number;
  /** The longest time from accepted to delivered. */
  longestMs: number;
}

/**
 * A number from 0 up to 1 that depends only on the text, so a run can be
 * repeated: the start of a hash of the text, read as a fraction.
 */
function randomFrom(text: string): number {
  return createHash('sha256').update(text).digest().readUInt32BE(0) / 2 ** 32;
}

/** A Fisher-Yates shuffle with our own random numbers. */
function shuffle(parts: readonly Part[], label: string): Part[] {
  const cards = [...parts];
  for (let i = cards.length - 1; i > 0; i--) {
    const j = Math.floor(randomFrom(`${label}:${i}`) * (i + 1));
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}

/**
 * Which part is killed when. The parts are dealt like cards: all six in a
 * shuffled order, then all six again. So a run of a minute kills every part at
 * least once, and no seed can leave Redis alone, say. A kill comes 2 to 4 s
 * after the part before it is back, and a part stays dead for 0.5 to 2 s.
 */
export function planKills(seed: number, loadMs: number): Kill[] {
  const kills: Kill[] = [];
  let atMs = 2000 + 2000 * randomFrom(`${seed}:first`);
  let deck: Part[] = [];
  for (let n = 0; ; n++) {
    const downMs = 500 + 1500 * randomFrom(`${seed}:down:${n}`);
    // Every part is back a moment before the load ends.
    if (atMs + downMs > loadMs - 1000) return kills;
    if (deck.length === 0) deck = shuffle(PARTS, `${seed}:deal:${n}`);
    kills.push({
      atMs: Math.round(atMs),
      part: deck.shift() as Part,
      downMs: Math.round(downMs),
    });
    atMs += downMs + 2000 + 2000 * randomFrom(`${seed}:gap:${n}`);
  }
}

/** The receiver answers 503 to the first try of about one event in twenty. */
export function isRefused(seed: number, eventNumber: number): boolean {
  return randomFrom(`${seed}:refuse:${eventNumber}`) < 0.05;
}

/** What was accepted, against what the receiver got. */
export function compare(
  accepted: ReadonlySet<string>,
  received: ReadonlyMap<string, Received>,
): Comparison {
  const result: Comparison = {
    delivered: 0,
    lost: [],
    moreThanOnce: 0,
    longestMs: 0,
  };
  for (const id of accepted) {
    const got = received.get(id);
    if (!got) {
      result.lost.push(id);
      continue;
    }
    result.delivered++;
    if (got.times > 1) result.moreThanOnce++;
    result.longestMs = Math.max(result.longestMs, got.afterMs);
  }
  return result;
}
