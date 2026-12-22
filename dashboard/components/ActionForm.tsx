'use client';

import { useActionState } from 'react';
import type { ActionState } from '@/lib/replay';
import { SubmitButton } from './SubmitButton';

/**
 * A button that runs a Server Action and shows its answer next to it: what the
 * action returned ("Replay queued", or why the API refused), else, when the
 * button is disabled, the reason. A reason in the text, not only in a `title`,
 * because touch and keyboard users never see a tooltip.
 */
export function ActionForm({
  action,
  children,
  variant,
  disabled = false,
  reason,
}: {
  action: (previous: ActionState, form: FormData) => Promise<ActionState>;
  children: React.ReactNode;
  variant?: 'primary' | 'secondary' | 'danger';
  disabled?: boolean;
  reason?: string;
}) {
  const [state, formAction] = useActionState(action, null);
  const note = state?.message ?? (disabled ? reason : undefined);
  return (
    <form action={formAction} className="action-form">
      <SubmitButton variant={variant} disabled={disabled}>
        {children}
      </SubmitButton>
      {note && (
        <span
          role="status"
          className={`action-note ${state && !state.ok ? 'error-text' : 'muted'}`}
        >
          {note}
        </span>
      )}
    </form>
  );
}
