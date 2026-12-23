'use server';

import { notFound } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { api, ApiError, isResourceId } from '@/lib/api';
import {
  replayErrorMessage,
  replayFailedMessage,
  type ActionState,
} from '@/lib/replay';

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
