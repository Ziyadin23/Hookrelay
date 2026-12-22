import { relativeTime, utcTime } from '@/lib/format';

/** "5m ago" as a <time> element: machine-readable, with the exact UTC time on hover. */
export function RelativeTime({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={utcTime(iso)}>
      {relativeTime(iso)}
    </time>
  );
}
