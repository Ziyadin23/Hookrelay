/**
 * The overview's answer in words (no React, so node --test can try every case):
 * is everything being delivered, and if not, what needs a person?
 */
import { count, duration, plural, utcClock } from './format.ts';
import type { FailingEndpoint, Stats, StatsCounts } from './types.ts';

/** The time ranges the overview offers. */
export const RANGES = [
  { hours: 1, label: '1 hour', span: 'last hour' },
  { hours: 24, label: '24 hours', span: 'last 24 hours' },
  { hours: 168, label: '7 days', span: 'last 7 days' },
];
export type Range = (typeof RANGES)[number];

/** The overview for a range; 24 hours is the plain address. */
export function rangeHref({ hours }: Range): string {
  return hours === 24 ? '/' : `/?hours=${hours}`;
}

/** `?hours=` as one of the ranges; 24 hours for anything else. */
export function parseRange(value: string | string[] | undefined): Range {
  return RANGES.find((range) => String(range.hours) === value) ?? RANGES[1];
}

export interface Statement {
  text: string;
  hint?: string;
}

export interface Answer {
  /** The colour of the marker beside the heading. The words say it too. */
  tone: 'good' | 'warn' | 'bad' | 'muted';
  /** The first is the heading, the others follow it. */
  statements: Statement[];
}

/**
 * Every problem there is, worst first; or, when there is none, what became of
 * the deliveries. It names the time looked at, because older failures are not
 * counted.
 */
export function overviewAnswer(stats: Stats, range: Range): Answer {
  const { totals, needsAttentionCount } = stats;
  const statements: Statement[] = [];

  if (needsAttentionCount > 0) {
    const endpoints = plural(
      needsAttentionCount,
      'endpoint needs',
      'endpoints need',
    );
    statements.push({ text: `${endpoints} your attention.` });
  }
  const waiting = waitingStatement(stats);
  if (waiting) statements.push(waiting);
  if (totals.retrying > 0) {
    const failed = plural(totals.retrying, 'delivery', 'deliveries');
    statements.push({
      text: `${failed} from the ${range.span} failed and will be tried again.`,
    });
  }

  if (statements.length === 0) return allWell(totals, range);
  return { tone: needsAttentionCount > 0 ? 'bad' : 'warn', statements };
}

/** A delivery is tried within seconds. This long without one is not normal. */
const STUCK_MS = 2 * 60_000;

/** Deliveries that were never tried: the worker is down, or held back. */
function waitingStatement(stats: Stats): Statement | null {
  const { waitingSince, from, to, totals } = stats;
  if (!waitingSince) return null;
  // Measured on the API's clock (`to`), not on this server's.
  if (Date.parse(to) - Date.parse(waitingSince) <= STUCK_MS) return null;

  const since = utcClock(waitingSince, new Date(to));
  // Those never tried among the deliveries looked at. An older wait isn't one
  // of them, and then there is no number to give.
  const untried = totals.pending - totals.retrying;
  const counted = Date.parse(waitingSince) >= Date.parse(from) && untried > 0;
  let text = `A delivery has been waiting for its first attempt since ${since}.`;
  if (counted && untried === 1) {
    text = `1 delivery has been waiting for its first attempt since ${since}.`;
  } else if (counted) {
    text = `${count(untried)} deliveries are waiting for their first attempt, the oldest since ${since}.`;
  }
  return {
    text,
    // Also held back without an attempt: a secret the worker can't decrypt
    // (the wrong SECRETS_ENCRYPTION_KEY), which only its log says.
    hint: 'If that doesn’t change, check that the worker is running and what its log says. A rate limit that is too low does it too.',
  };
}

/** Nothing is wrong: what became of what was sent. */
function allWell(totals: StatsCounts, { span }: Range): Answer {
  const { succeeded, failed, pending } = totals;
  const onTheWay = pending === 1 ? 'on its way' : 'on their way';
  let answer: Answer;
  if (succeeded > 0) {
    const except = pending
      ? `, apart from ${count(pending)} still ${onTheWay}`
      : '';
    answer = {
      tone: 'good',
      statements: [
        { text: `Everything from the ${span} was delivered${except}.` },
      ],
    };
  } else {
    const text = pending
      ? `${plural(pending, 'delivery', 'deliveries')} from the ${span} ${pending === 1 ? 'is' : 'are'} ${onTheWay}.`
      : `Nothing was sent in the ${span}.`;
    answer = { tone: 'muted', statements: [{ text }] };
  }
  // With nothing to deal with, every failed delivery has been replayed. It is
  // still counted as failed, so say what became of it.
  if (failed > 0) {
    const deliveries = plural(
      failed,
      'failed delivery has',
      'failed deliveries have',
    );
    answer.statements.push({ text: `${deliveries} been replayed.` });
  }
  return answer;
}

/** A failing endpoint's row: why it is there. */
export function whyFailing(endpoint: FailingEndpoint, now: Date): string[] {
  const { enabled, disabledReason, disabledAt, deadLetters, retrying } =
    endpoint;
  const why: string[] = [];
  if (!enabled) {
    const since = disabledAt ? `, since ${utcClock(disabledAt, now)}` : '';
    why.push(`${disabledReason ?? 'Disabled'}${since}`);
  }
  if (deadLetters > 0) {
    why.push(plural(deadLetters, 'dead letter'));
  }
  if (retrying > 0) why.push(`${count(retrying)} being retried`);
  return why;
}

/** Where to act on a failing endpoint: its dead letters, if it has any. */
export function placeToAct({ id, deadLetters }: FailingEndpoint): string {
  return deadLetters > 0
    ? `/endpoints/${id}?status=FAILED`
    : `/endpoints/${id}`;
}

/** The API's 50th and 95th percentile, in words. */
export function latencyWords({ p50, p95 }: { p50: number; p95: number }) {
  return `Half were delivered within ${duration(p50)}, and 95 in 100 within ${duration(p95)}.`;
}

/** 5 -> "5 minutes", 360 -> "6 hours". */
export function bucketLength(minutes: number): string {
  return minutes < 60
    ? plural(minutes, 'minute')
    : plural(minutes / 60, 'hour');
}
