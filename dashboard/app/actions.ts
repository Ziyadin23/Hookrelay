'use server';

import { notFound, redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { api, ApiError, isResourceId } from '@/lib/api';
import { readLoginConfig } from '@/lib/login-config';
import { createLoginThrottle } from '@/lib/login-throttle';
import {
  replayErrorMessage,
  replayFailedMessage,
  type ActionState,
} from '@/lib/replay';
import { endSession, startSession } from '@/lib/session';
import { samePassword } from '@/lib/session-token';

// Server Actions: run on the dashboard's server, where the API key lives.
// An exported Server Action is a public POST endpoint, and action.bind(null, id)
// doesn't hide the id: the form carries it in plaintext. So every id here is
// untrusted input: one that can't be ours shows the not-found page, as before,
// and lib/api.ts checks it again before it goes into a path.
//
// What the API refuses (409: a delivery is in progress, the endpoint is
// disabled; 404: it was deleted) is not an error of the dashboard: the action
// RETURNS the message and the form shows it next to the button. A thrown error
// goes to the error boundary, and in production Next.js hides its message.
// Each action is used with useActionState, so it takes the previous state and
// the form data first (unused).
//
// The login is checked in lib/api.ts, so an action that calls the API needs no
// check of its own: without a session it redirects to /login.

function requireIds(...ids: string[]): void {
  if (!ids.every(isResourceId)) notFound();
}

/** Runs `work`; an answer of the API that says no becomes a message to show. */
async function report(work: () => Promise<string>): Promise<ActionState> {
  try {
    return { ok: true, message: await work() };
  } catch (error) {
    if (error instanceof ApiError) {
      return {
        ok: false,
        message: replayErrorMessage(error.status, error.message),
      };
    }
    throw error;
  }
}

export async function replayFailed(
  eventId: string,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  requireIds(eventId);
  return report(async () => {
    const result = await api.replayFailed(eventId);
    revalidatePath(`/events/${eventId}`);
    return replayFailedMessage(
      result.data.length,
      result.skippedDisabledEndpointIds.length,
    );
  });
}

export async function replayToEndpoint(
  eventId: string,
  endpointId: string,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  requireIds(eventId, endpointId);
  return report(async () => {
    await api.replayToEndpoint(eventId, endpointId);
    revalidatePath(`/events/${eventId}`);
    revalidatePath(`/endpoints/${endpointId}`);
    return 'Replay queued';
  });
}

export async function setEndpointEnabled(
  endpointId: string,
  enabled: boolean,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  requireIds(endpointId);
  return report(async () => {
    await api.setEndpointEnabled(endpointId, enabled);
    revalidatePath('/endpoints');
    revalidatePath(`/endpoints/${endpointId}`);
    return enabled ? 'Endpoint enabled' : 'Endpoint disabled';
  });
}

// ---- the login (no API call, so no session is needed) ------------------------

// One line for the whole process: see lib/login-throttle.ts.
const passwordAttempt = createLoginThrottle();

export type LoginState = { error: string } | null;

export async function logIn(
  _previous: LoginState,
  form: FormData,
): Promise<LoginState> {
  const login = readLoginConfig(process.env);
  // Off or not set up: there is no password to check.
  if (login.state !== 'on') redirect('/login');

  const password = form.get('password');
  if (typeof password !== 'string' || !password) {
    return { error: 'Enter the password.' };
  }
  const answer = await passwordAttempt(() =>
    samePassword(password, login.password),
  );
  if (answer === 'busy') {
    return { error: 'Too many attempts at once. Try again in a few seconds.' };
  }
  if (answer === 'wrong') return { error: 'Wrong password.' };

  await startSession(login.password);
  // To the start page, not the page that was asked for: a Server Component
  // isn't told its own address.
  redirect('/');
}

export async function logOut(): Promise<void> {
  await endSession();
  redirect('/login');
}
