'use client';

import { useActionState } from 'react';
import type { ReplayMissedState } from '@/app/actions';
import { DEFAULT_RANGE, RANGES } from '@/lib/replay-missed';
import { SubmitButton } from './SubmitButton';

/**
 * Sends an endpoint what it missed while its receiver was down or it was
 * disabled. One press asks the API for batch after batch; if that takes long,
 * it says how far it got and the button becomes "Continue".
 */
export function ReplayMissed({
  action,
  enabled,
}: {
  action: (
    previous: ReplayMissedState,
    form: FormData,
  ) => Promise<ReplayMissedState>;
  enabled: boolean;
}) {
  const [state, formAction] = useActionState(action, null);
  const more = state?.more;
  const note = state?.message ?? (enabled ? undefined : 'Endpoint is disabled');
  return (
    // Folded away until it is used; an answer is never folded away.
    <details className="panel" open={state !== null}>
      <summary>
        <h2>Replay missed events</h2>
      </summary>
      <p className="muted">
        Sends the events this endpoint is subscribed to and never got: those
        with no delivery to it, or whose last one failed. That includes events
        from before the endpoint was added. Test events are left out, and so is
        the event that says this endpoint was disabled.
      </p>
      <form action={formAction} className="action-form">
        {more ? (
          // The same pass goes on: from the same moment, after the last event.
          <>
            <input type="hidden" name="since" value={more.since} />
            <input type="hidden" name="cursor" value={more.cursor} />
            <input type="hidden" name="replayed" value={more.replayed} />
          </>
        ) : (
          <label>
            How far back{' '}
            {/* A new key after an answer: a reset form shows it again. */}
            <select
              key={state?.range}
              name="range"
              defaultValue={state?.range ?? DEFAULT_RANGE}
            >
              {RANGES.map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        <SubmitButton disabled={!enabled}>
          {more ? 'Continue' : 'Replay missed events'}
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
    </details>
  );
}
