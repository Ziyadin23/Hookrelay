/**
 * "Replay missed events" (POST /v1/endpoints/:id/replay, ADR 0013), pure so it
 * is unit-tested with node --test. One call of the API looks at 500 events, so
 * the dashboard calls again from `nextCursor` until there is none, or until it
 * has gone on so long that the page should answer.
 */
import { plural } from './replay.ts';

const HOUR = 60 * 60 * 1000;

/** How far back the form offers to go. */
export const RANGES = [
  { value: 'hour', label: 'Last hour', ms: HOUR },
  { value: 'day', label: 'Last 24 hours', ms: 24 * HOUR },
  { value: 'week', label: 'Last 7 days', ms: 7 * 24 * HOUR },
  { value: 'month', label: 'Last 30 days', ms: 30 * 24 * HOUR },
];
/** Chosen at first: long enough for an outage noticed the next morning. */
export const DEFAULT_RANGE = 'day';

/** When that range began, as the API takes it. */
export function sinceFor(
  range: string | undefined,
  now: number,
): string | undefined {
  const found = RANGES.find((r) => r.value === range);
  return found && new Date(now - found.ms).toISOString();
}

/** One press of the button stops calling after this long. */
const BUDGET_MS = 15_000;

export interface ReplayPass {
  replayed: number;
  /** Where to go on; null once every event has been looked at. */
  cursor: string | null;
  /** Why it stopped early, if a call failed. */
  error?: unknown;
}

/** Calls `replayBatch` from `from` on, and adds up what it replayed. */
export async function replayInBatches(
  replayBatch: (
    cursor: string | undefined,
  ) => Promise<{ replayed: number; nextCursor: string | null }>,
  from: string | undefined,
  { budgetMs = BUDGET_MS, now = Date.now } = {},
): Promise<ReplayPass> {
  const deadline = now() + budgetMs;
  let replayed = 0;
  let cursor = from;
  try {
    do {
      const batch = await replayBatch(cursor);
      replayed += batch.replayed;
      cursor = batch.nextCursor ?? undefined;
    } while (cursor && now() < deadline);
  } catch (error) {
    // What was done stays done: say so, and where to take it up again.
    return { replayed, cursor: cursor ?? null, error };
  }
  return { replayed, cursor: cursor ?? null };
}

/**
 * What to say after a press. `replayed` counts the whole pass, `more` says that
 * there are events left to look at, `problem` why a call failed.
 */
export function replayMissedMessage(
  replayed: number,
  more: boolean,
  problem?: string,
): string {
  const queued = `${plural(replayed, 'missed event')} queued`;
  if (problem) {
    return replayed > 0 ? `${queued}, then it stopped: ${problem}` : problem;
  }
  if (more) {
    const soFar = replayed > 0 ? `${queued} so far.` : 'None missed so far.';
    return `${soFar} There are more events to check: press Continue.`;
  }
  return replayed > 0
    ? `${queued} for delivery.`
    : 'Nothing was missed in that time.';
}
