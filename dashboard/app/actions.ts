'use server';

import { revalidatePath } from 'next/cache';
import { api } from '@/lib/api';
import { orNotFound } from '@/lib/load';

// Server Actions: run on the dashboard's server, where the API key lives.
// An exported Server Action is a public POST endpoint, and action.bind(null, id)
// doesn't hide the id: the form carries it in plaintext. So every id here is
// untrusted input. lib/api.ts rejects one that can't be ours, and orNotFound
// shows the not-found page for it, as for an id that doesn't exist.

export async function replayFailed(eventId: string): Promise<void> {
  await orNotFound(api.replayFailed(eventId));
  revalidatePath(`/events/${eventId}`);
}

export async function replayToEndpoint(
  eventId: string,
  endpointId: string,
): Promise<void> {
  await orNotFound(api.replayToEndpoint(eventId, endpointId));
  revalidatePath(`/events/${eventId}`);
  revalidatePath(`/endpoints/${endpointId}`);
}

export async function setEndpointEnabled(
  endpointId: string,
  enabled: boolean,
): Promise<void> {
  await orNotFound(api.setEndpointEnabled(endpointId, enabled));
  revalidatePath('/endpoints');
  revalidatePath(`/endpoints/${endpointId}`);
}
