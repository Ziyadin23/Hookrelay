import { humanize, tone } from '@/lib/format';

export function Badge({ value, label }: { value: string; label?: string }) {
  return (
    <span className={`badge badge-${tone(value)}`}>
      {label ?? humanize(value)}
    </span>
  );
}
