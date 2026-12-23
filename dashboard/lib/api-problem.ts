/** What the dashboard tells a person when a call to the API failed. */
export interface ApiProblem {
  title: string;
  /** The reason, as the API client worded it, or the API's own message. */
  detail: string;
  /** What to check or change. */
  hint: string;
}

/**
 * The words for an ApiError, by its status. Next.js hides the message of an
 * error thrown out of a page in production, so a page shows these itself
 * (components/withApiProblem.tsx). The messages are ours or the API's own
 * ("Invalid API key"); neither contains the key, and nothing here may.
 * Status 0 means no answer came (unreachable, timed out, or not configured).
 */
export function describeApiProblem(
  status: number,
  message: string,
): ApiProblem {
  if (status === 0) {
    return {
      title: "Can't get an answer from the API",
      detail: message,
      hint: 'Check that the API is running and that HOOKRELAY_API_URL points to it (see dashboard/.env.example).',
    };
  }
  if (status === 401) {
    return {
      title: 'The API refused the dashboard’s key',
      detail: message,
      hint: 'Set HOOKRELAY_API_KEY to the API key of an application (not the admin key), then restart the dashboard.',
    };
  }
  return {
    title: `The API answered ${status}`,
    detail: message,
    hint: 'This is the API’s own answer. Its log has more.',
  };
}
