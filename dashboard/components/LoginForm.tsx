'use client';

import { useActionState, useEffect, useRef } from 'react';
import { logIn } from '@/app/actions';
import { SubmitButton } from './SubmitButton';

export function LoginForm() {
  const [state, formAction, pending] = useActionState(logIn, null);
  const passwordField = useRef<HTMLInputElement>(null);
  // After a refused attempt, back to the field (React has emptied it).
  useEffect(() => {
    if (state) passwordField.current?.focus();
  }, [state]);
  // Taken off the page while an attempt is on its way, so that the same message
  // a second time is announced again.
  const error = pending ? undefined : state?.error;

  return (
    <form action={formAction}>
      {/* Password managers file a password under a user name: there is one. */}
      <input
        type="text"
        name="username"
        autoComplete="username"
        defaultValue="dashboard"
        readOnly
        hidden
      />
      <label htmlFor="password">Password</label>
      <input
        ref={passwordField}
        id="password"
        name="password"
        type="password"
        autoComplete="current-password"
        required
        autoFocus
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? 'password-error' : undefined}
      />
      <p id="password-error" role="alert" className="error-text">
        {error}
      </p>
      <SubmitButton variant="primary">Log in</SubmitButton>
    </form>
  );
}
