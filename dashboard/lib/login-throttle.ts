/** Pure (no Next) so it is unit-testable with node --test. */

import { setTimeout as sleep } from 'node:timers/promises';

export const WRONG_PASSWORD_DELAY_MS = 1000;
export const MAX_ATTEMPTS_IN_LINE = 5;

export type Attempt = 'right' | 'wrong' | 'busy';

/**
 * Slows down password guessing. Passwords are looked at one at a time, and a
 * wrong one is answered after a delay, so a guesser gets about one try a second
 * however many requests they send at once. Only a few may wait in line: any
 * more are refused at once, without being looked at, so a flood can't pile up
 * in memory. The price: while someone floods it, your own login can be refused
 * too, until they stop. The line is one per dashboard process, for everyone: it
 * does not tell callers apart by address, which a caller can often forge.
 */
export function createLoginThrottle(
  wait: (ms: number) => Promise<unknown> = sleep,
) {
  let inLine = 0;
  let previous: Promise<unknown> = Promise.resolve();

  return function attempt(isRight: () => boolean): Promise<Attempt> {
    if (inLine >= MAX_ATTEMPTS_IN_LINE) return Promise.resolve('busy');
    inLine += 1;
    const answer = previous.then(async (): Promise<Attempt> => {
      try {
        if (isRight()) return 'right';
        await wait(WRONG_PASSWORD_DELAY_MS);
        return 'wrong';
      } finally {
        inLine -= 1;
      }
    });
    // The next one starts after this one, also if this one failed.
    previous = answer.catch(() => {});
    return answer;
  };
}
