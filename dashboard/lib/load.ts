import 'server-only';
import { notFound } from 'next/navigation';
import { ApiError } from './api';

/** Turns the API's 404 into the dashboard's not-found page. */
export async function orNotFound<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    throw error;
  }
}
