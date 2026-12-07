'use client';

import { useFormStatus } from 'react-dom';

/** A form button that disables itself while its server action runs. */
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
      disabled={disabled || pending}
      title={title}
    >
      {pending ? 'Working…' : children}
    </button>
  );
}
