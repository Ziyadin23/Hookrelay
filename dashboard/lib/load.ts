import 'server-only';
import { notFound } from 'next/navigation';
import { ApiError } from './api.ts';

/** Turns the API's 404 into the dashboard's not-found page. */
export async function orNotFound<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    throw error;
  }
}

/** Turns the API's 404 into `null`, for a resource that may have been deleted. */
export async function orNull<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/**
 * Turns the API's 503 into `null`: the statistics took too long to count.
 */
export async function orTooSlow<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof ApiError && error.status === 503) return null;
    throw error;
  }
}

/**
 * Turns the API's 400 into `null`, for a list whose filter or cursor the API
 * refused (a hand-edited URL). The page says so instead of showing the error
 * page. Any other error is not caught here: it still goes to the error page.
 */
export async function orBadRequest<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof ApiError && error.status === 400) return null;
    throw error;
  }
}
