import { retryAfterSeconds } from './ingest-rate-limit.guard.js';

describe('retryAfterSeconds', () => {
  // Retry-After is whole seconds: round up (a token 1 ms away is not "now"),
  // and never 0, which would tell a client to retry immediately.
  it.each([
    [0, 1],
    [1, 1],
    [334, 1],
    [999, 1],
    [1000, 1],
    [1001, 2],
    [2500, 3],
  ])('%i ms -> %i s', (ms, seconds) => {
    expect(retryAfterSeconds(ms)).toBe(seconds);
  });
});
