'use client';

import { useActionState } from 'react';
import type { ActionState } from '@/lib/replay';
import { SubmitButton } from './SubmitButton';

/**
 * Delete in two steps without any JavaScript: open the box, then press the
 * button. It stays open when the API refused, so that the reason is seen.
 */
export function DeleteEndpoint({
  action,
}: {
  action: (previous: ActionState, form: FormData) => Promise<ActionState>;
}) {
  const [state, formAction] = useActionState(action, null);
  return (
    <details className="panel" open={state ? true : undefined}>
      <summary>Delete endpoint</summary>
      <p>
        This deletes the endpoint and its delivery history, and can’t be undone.
        Your events stay. To only stop deliveries, disable the endpoint instead.
      </p>
      <form action={formAction} className="action-form">
        <SubmitButton variant="danger">Delete this endpoint</SubmitButton>
        {state && (
          <span role="status" className="action-note error-text">
            {state.message}
          </span>
        )}
      </form>
    </details>
  );
}
