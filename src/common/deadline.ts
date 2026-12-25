/**
 * Waits for `work`, but no longer than `ms`: then it answers 'timeout', while
 * the work carries on in the background.
 *
 * For Redis commands on the API's connection. While Redis is disconnected they
 * are rejected at once (no offline queue, see QueueModule), but one that is
 * connected and not answering (a half-open TCP connection, a stalled server)
 * would keep the request waiting for as long as that lasts.
 */
export async function withDeadline<T>(
  work: Promise<T>,
  ms: number,
): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
