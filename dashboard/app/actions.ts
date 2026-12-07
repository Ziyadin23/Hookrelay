'use server';

import { revalidatePath } from 'next/cache';
import { api } from '@/lib/api';

// Server Actions: run on the dashboard's server, where the API key lives.
// IDs are bound on the server (action.bind), not taken from form fields.

export async function replayFailed(eventId: string): Promise<void> {
  await api.replayFailed(eventId);
  revalidatePath(`/events/${eventId}`);
}

export async function replayToEndpoint(
  eventId: string,
  endpointId: string,
): Promise<void> {
  await api.replayToEndpoint(eventId, endpointId);
  revalidatePath(`/events/${eventId}`);
  revalidatePath(`/endpoints/${endpointId}`);
}

export async function setEndpointEnabled(
  endpointId: string,
  enabled: boolean,
): Promise<void> {
  await api.setEndpointEnabled(endpointId, enabled);
  revalidatePath('/endpoints');
  revalidatePath(`/endpoints/${endpointId}`);
}
