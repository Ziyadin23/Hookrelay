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

/** 87 -> "87 ms", 1530 -> "1.5 s". */
export function duration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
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
