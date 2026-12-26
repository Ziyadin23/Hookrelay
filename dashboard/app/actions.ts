'use server';

import { notFound, redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { api, ApiError, isResourceId } from '@/lib/api';
import {
  createBody,
  readFields,
  sortMessages,
  updateBody,
  type EndpointFormState,
  type Fields,
} from '@/lib/endpoint-form';
import { readLoginConfig } from '@/lib/login-config';
import {
  replayInBatches,
  replayMissedMessage,
  sinceFor,
} from '@/lib/replay-missed';
import { createLoginThrottle } from '@/lib/login-throttle';
import {
  replayErrorMessage,
  replayFailedMessage,
  type ActionState,
} from '@/lib/replay';
import { endSession, startSession } from '@/lib/session';
import { samePassword } from '@/lib/session-token';
import type { Endpoint } from '@/lib/types';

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
// Each action is used with useActionState, so after its own arguments it takes
// the previous state and the form data.
//
// The login is checked in lib/api.ts, so an action that calls the API needs no
// check of its own: without a session it redirects to /login.

function requireIds(...ids: string[]): void {
  if (!ids.every(isResourceId)) notFound();
}

/**
 * Runs `work`; an answer of the API that says no becomes a message to show.
 * Such an answer often means that the page is out of date (the endpoint was
 * disabled, or the delivery finished, since it was loaded), so a page named in
 * `stale` is drawn again, with the buttons that fit what is true now.
 */
async function report(
  work: () => Promise<string>,
  stale?: string,
): Promise<ActionState> {
  try {
    return { ok: true, message: await work() };
  } catch (error) {
    if (error instanceof ApiError) {
      if (stale) revalidatePath(stale);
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

/**
 * The button on a delivery's row: "Retry now" (brings the waiting attempt
 * forward) or "Replay" (a new delivery). One action for both, because a row
 * changes from one to the other, and without JavaScript React hands an answer
 * back only to the action that was asked.
 */
export async function redeliver(
  eventId: string,
  endpointId: string,
  how: 'retry' | 'replay',
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  requireIds(eventId, endpointId);
  return report(async () => {
    if (how === 'retry') await api.retryNow(eventId, endpointId);
    else await api.replayToEndpoint(eventId, endpointId);
    revalidatePath(`/events/${eventId}`);
    revalidatePath(`/endpoints/${endpointId}`);
    // In the past tense: the attempt may have been made by now.
    return how === 'retry' ? 'Next attempt brought forward' : 'Replay queued';
  }, `/events/${eventId}`);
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

// ---- endpoints ---------------------------------------------------------------

/**
 * The form again, with what was typed and why the API refused it. The bot token
 * is left out: a secret that was sent never comes back to the browser.
 */
function refused(
  error: unknown,
  typed: Fields,
  rest: { type?: string; was?: Fields },
): EndpointFormState {
  if (!(error instanceof ApiError)) throw error;
  const problems =
    error.status === 400
      ? sortMessages(error.messages)
      : { fields: {}, rest: [replayErrorMessage(error.status, error.message)] };
  return {
    ...rest,
    typed: { ...typed, 'telegram.botToken': '' },
    problems,
  };
}

export async function createEndpoint(
  _previous: EndpointFormState,
  form: FormData,
): Promise<EndpointFormState> {
  const type = String(form.get('type'));
  const typed = readFields(form);
  let created: Endpoint;
  try {
    created = await api.createEndpoint(createBody(type, typed));
  } catch (error) {
    return refused(error, typed, { type });
  }
  revalidatePath('/endpoints');
  redirect(`/endpoints/${created.id}?created=1`);
}

export async function updateEndpoint(
  endpointId: string,
  _previous: EndpointFormState,
  form: FormData,
): Promise<EndpointFormState> {
  requireIds(endpointId);
  const typed = readFields(form);
  const was = readFields(form, 'was.'); // what the form was opened with
  const body = updateBody(typed, was);
  if (Object.keys(body).length === 0) redirect(`/endpoints/${endpointId}`);
  try {
    await api.updateEndpoint(endpointId, body);
  } catch (error) {
    return refused(error, typed, { was });
  }
  revalidatePath('/endpoints');
  revalidatePath(`/endpoints/${endpointId}`);
  redirect(`/endpoints/${endpointId}?saved=1`);
}

export async function deleteEndpoint(
  endpointId: string,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  requireIds(endpointId);
  return report(async () => {
    await api.deleteEndpoint(endpointId);
    revalidatePath('/endpoints');
    // It leaves by throwing, which report() lets through.
    redirect('/endpoints?deleted=1');
  });
}

export type SecretState =
  { secret: string; oldSecretValidUntil?: string } | { error: string } | null;

/**
 * "Show secret" and "Rotate secret" are one action, so that the page holds one
 * answer, the latest.
 */
export async function signingSecret(
  endpointId: string,
  _previous: SecretState,
  form: FormData,
): Promise<SecretState> {
  requireIds(endpointId);
  try {
    if (form.get('rotate')) {
      const rotated = await api.rotateEndpointSecret(endpointId);
      return {
        secret: rotated.secret,
        oldSecretValidUntil: rotated.previousSecretValidUntil,
      };
    }
    const { secret } = await api.getEndpointSecret(endpointId);
    return { secret };
  } catch (error) {
    if (error instanceof ApiError) {
      return { error: replayErrorMessage(error.status, error.message) };
    }
    throw error;
  }
}

/** The "Replay missed events" form after a press. */
export type ReplayMissedState = {
  ok: boolean;
  message: string;
  /** What was chosen, so that it stays chosen. */
  range?: string;
  /** Set while events are left to look at: what "Continue" sends back. */
  more?: { since: string; cursor: string; replayed: number };
} | null;

export async function replayMissed(
  endpointId: string,
  previous: ReplayMissedState,
  form: FormData,
): Promise<ReplayMissedState> {
  requireIds(endpointId);
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' && value ? value : undefined;
  };
  const range = field('range') ?? previous?.range;
  // Worked out once, when a pass starts: "Continue" sends the same one back.
  const since = field('since') ?? sinceFor(range, Date.now()) ?? '';
  const pass = await replayInBatches(
    (cursor) => api.replayMissed(endpointId, { since, cursor }),
    field('cursor'),
  );
  const { error, cursor } = pass;
  if (error !== undefined && !(error instanceof ApiError)) throw error;
  // Also after a refusal: see report().
  if (pass.replayed > 0 || error) revalidatePath(`/endpoints/${endpointId}`);
  // The count of the whole pass, not only of this press.
  const replayed = Number(field('replayed') ?? 0) + pass.replayed;
  const problem = error && replayErrorMessage(error.status, error.message);
  return {
    ok: !problem,
    message: replayMissedMessage(replayed, cursor !== null, problem),
    range,
    more: cursor === null ? undefined : { since, cursor, replayed },
  };
}

/** Sends a test event and goes to its page, where the delivery can be watched. */
export async function sendTestEvent(
  endpointId: string,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  requireIds(endpointId);
  return report(async () => {
    const event = await api.sendTestEvent(endpointId);
    revalidatePath(`/endpoints/${endpointId}`);
    redirect(`/events/${event.id}`);
  }, `/endpoints/${endpointId}`);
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
