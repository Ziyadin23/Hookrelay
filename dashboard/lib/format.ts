/** Pure display helpers (no React, no Next) so they're unit-testable with node --test. */

/** "just now", "42s ago", "5m ago", "3h ago", "2d ago"; future times as "in 5m". */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const diffMs = new Date(iso).getTime() - now.getTime();
  const abs = Math.abs(diffMs);
  if (abs < 5_000) return 'just now';
  const units: [number, string][] = [
    [86_400_000, 'd'],
    [3_600_000, 'h'],
    [60_000, 'm'],
    [1_000, 's'],
  ];
  const [size, unit] = units.find(([ms]) => abs >= ms) ?? [1_000, 's'];
  const value = `${Math.floor(abs / size)}${unit}`;
  return diffMs < 0 ? `${value} ago` : `in ${value}`;
}

/**
 * An instant as "2026-12-22 10:21:09 UTC". The pages are rendered on the
 * server, so a locale-formatted time would use the SERVER's language and time
 * zone, and show neither. UTC is the same wherever it is read, and says so.
 */
export function utcTime(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** 87 -> "87 ms", 1530 -> "1.5 s", 252000 -> "4.2 min", 12.5 h of retries too. */
export function duration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)} min`;
  return `${(ms / 3_600_000).toFixed(1)} h`;
}

/** "26 Dec", the day in UTC. */
export function utcDay(at: Date): string {
  const month = at.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  return `${at.getUTCDate()} ${month}`;
}

/**
 * "14:02 UTC" for today, "25 Dec, 23:59 UTC" for another day. `now` says which
 * day is today.
 */
export function utcClock(iso: string, now: Date): string {
  const at = new Date(iso);
  const time = `${at.toISOString().slice(11, 16)} UTC`;
  return utcDay(at) === utcDay(now) ? time : `${utcDay(at)}, ${time}`;
}

/**
 * 1234567 -> "1,234,567". In one fixed language: the server's own says nothing
 * about the reader's.
 */
export function count(n: number): string {
  return n.toLocaleString('en-US');
}

/** "1 endpoint", "12,000 endpoints"; give the plural where an "s" isn't it. */
export function plural(n: number, word: string, many = `${word}s`): string {
  return `${count(n)} ${n === 1 ? word : many}`;
}

/**
 * How many of the finished deliveries succeeded, as "99.9%"; null while none has
 * finished. Rounded down, so that one failure in a million is never "100%".
 */
export function shareDelivered(
  succeeded: number,
  failed: number,
): string | null {
  const finished = succeeded + failed;
  if (finished === 0) return null;
  const tenths = Math.floor((succeeded * 1000) / finished); // of a percent
  if (tenths === 0 && succeeded > 0) return 'under 0.1%';
  return `${tenths / 10}%`;
}

/** CSS modifier for a status or outcome badge. */
export function tone(value: string): 'good' | 'warn' | 'bad' | 'muted' {
  switch (value) {
    case 'SUCCEEDED':
    case 'SUCCESS':
    case 'enabled':
      return 'good';
    case 'PENDING':
    case 'RETRYABLE_FAILURE':
      return 'warn';
    case 'FAILED':
    case 'PERMANENT_FAILURE':
    case 'disabled':
      return 'bad';
    default:
      return 'muted';
  }
}

/** "RETRYABLE_FAILURE" -> "retryable failure". */
export function humanize(value: string): string {
  return value.toLowerCase().replaceAll('_', ' ');
}

/** Where an endpoint sends, in one line. */
export function destination(endpoint: {
  type: 'HTTP' | 'TELEGRAM';
  url: string | null;
  telegramChatId: string | null;
}): string {
  return endpoint.type === 'TELEGRAM'
    ? `Telegram chat ${endpoint.telegramChatId ?? '?'}`
    : (endpoint.url ?? '?');
}

/** Delivery counts by status, for an event's one-line summary. */
export function summarize(statuses: string[]): string {
  if (statuses.length === 0) return 'no subscribers';
  const counts = new Map<string, number>();
  for (const status of statuses)
    counts.set(status, (counts.get(status) ?? 0) + 1);
  return [...counts]
    .map(([status, count]) => `${count} ${humanize(status)}`)
    .join(' · ');
}
