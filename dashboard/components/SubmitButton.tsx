'use client';

import { useFormStatus } from 'react-dom';
import { pendingButton } from '@/lib/pending-button';

/** A form button that can’t be pressed again while its server action runs. */
export function SubmitButton({
  children,
  variant = 'secondary',
  disabled = false,
  title,
}: {
  children: React.ReactNode;
  variant?: 'primary' | 'secondary' | 'danger';
  disabled?: boolean;
  title?: string;
}) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      className={`button button-${variant}`}
      title={title}
      {...pendingButton({ pending, disabled })}
    >
      {pending ? 'Working…' : children}
    </button>
  );
}
