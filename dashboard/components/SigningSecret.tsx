'use client';

import { useActionState, useEffect, useState } from 'react';
import type { SecretState } from '@/app/actions';
import { utcTime } from '@/lib/format';
import { VERIFY_DOCS_URL, VERIFY_SNIPPET } from '@/lib/verify-webhooks';
import { SubmitButton } from './SubmitButton';

/**
 * An HTTP endpoint's signing secret. It is not in the page until it is asked
 * for. Rotating takes two steps: open the box, then press the button.
 *
 * People come to this page to look at deliveries, so the whole thing is folded
 * away once there are some. An answer (the secret, or why not) is never folded
 * away, also without JavaScript, where it arrives with a whole new page.
 */
export function SigningSecret({
  action,
  nothingSentYet,
}: {
  action: (previous: SecretState, form: FormData) => Promise<SecretState>;
  nothingSentYet: boolean;
}) {
  const [state, formAction] = useActionState(action, null);
  const rotatedUntil =
    state && 'secret' in state ? state.oldSecretValidUntil : undefined;
  return (
    <details className="panel" open={nothingSentYet || state !== null}>
      <summary>
        <h2>Signing secret</h2>
      </summary>
      <p className="muted">
        Every request is signed with it, so that your receiver can tell that it
        is from Hookrelay.
      </p>

      {state && 'secret' in state ? (
        <>
          <SecretValue key={state.secret} secret={state.secret} />
          {rotatedUntil && (
            <p role="status">
              Secret rotated. Until {utcTime(rotatedUntil)}, requests are signed
              with the old secret too.
            </p>
          )}
        </>
      ) : (
        <form action={formAction}>
          <SubmitButton>Show secret</SubmitButton>
        </form>
      )}
      {state && 'error' in state && (
        <p role="alert" className="error-text">
          {state.error}
        </p>
      )}

      {/* A new key closes the box after a rotation: a second click in there
          would end the old secret's 24 hours at once. */}
      <details key={rotatedUntil}>
        <summary>Rotate secret…</summary>
        <p>
          This makes a new secret. For 24 hours every request is signed with
          both the old and the new one, so you can change your receiver over
          without losing a webhook. Rotating again within those 24 hours stops
          the oldest secret at once.
        </p>
        <form action={formAction}>
          <input type="hidden" name="rotate" value="yes" />
          <SubmitButton variant="danger">Rotate secret</SubmitButton>
        </form>
      </details>

      <details>
        <summary>How to verify a webhook</summary>
        <p>
          Each request has the headers <code>webhook-id</code>,{' '}
          <code>webhook-timestamp</code> and <code>webhook-signature</code>.
          Check the signature against the raw body, before you parse it. In
          Node:
        </p>
        <pre role="region" aria-label="Verification example" tabIndex={0}>
          <code>{VERIFY_SNIPPET}</code>
        </pre>
        <p>
          <a href={VERIFY_DOCS_URL}>More about verifying webhooks</a>
        </p>
      </details>
    </details>
  );
}

/** The secret, easy to select, and "Copy" where the browser allows copying. */
function SecretValue({ secret }: { secret: string }) {
  // There is a clipboard only in a running page, over HTTPS or on localhost.
  const [canCopy, setCanCopy] = useState(false);
  const [note, setNote] = useState('');
  useEffect(() => setCanCopy(Boolean(navigator.clipboard)), []);

  const selectAll = (event: React.SyntheticEvent<HTMLInputElement>) =>
    event.currentTarget.select();
  const copy = () =>
    navigator.clipboard.writeText(secret).then(
      () => setNote('Copied'),
      () => setNote('Not copied. Select the secret and copy it.'),
    );

  return (
    <div className="secret">
      {/* The button that asked for it is gone, so the focus comes here. */}
      <input
        autoFocus
        readOnly
        value={secret}
        aria-label="Signing secret"
        onFocus={selectAll}
        onClick={selectAll}
      />
      {canCopy && (
        <button
          type="button"
          className="button button-secondary"
          onClick={copy}
        >
          Copy
        </button>
      )}
      <span role="status" className="muted small">
        {note}
      </span>
    </div>
  );
}
