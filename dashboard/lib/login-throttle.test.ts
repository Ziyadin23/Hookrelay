import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import {
  createLoginThrottle,
  MAX_ATTEMPTS_IN_LINE,
  WRONG_PASSWORD_DELAY_MS,
} from './login-throttle.ts';

/** A wait the test ends by hand, so no test has to wait for real. */
function fakeWait() {
  const waiting: (() => void)[] = [];
  const asked: number[] = [];
  return {
    asked,
    wait: (ms: number) => {
      asked.push(ms);
      return new Promise<void>((resolve) => waiting.push(resolve));
    },
    /** Lets the oldest wait end, then lets what was behind it run. */
    async end() {
      waiting.shift()?.();
      await tick();
    },
  };
}

const right = () => true;
const wrong = () => false;

describe('the login throttle', () => {
  it('answers the right password at once, without a delay', async () => {
    const fake = fakeWait();
    const attempt = createLoginThrottle(fake.wait);

    assert.equal(await attempt(right), 'right');
    assert.deepEqual(fake.asked, []);
  });

  it('answers a wrong password only after a delay', async () => {
    const fake = fakeWait();
    const attempt = createLoginThrottle(fake.wait);
    let answer: string | undefined;

    void attempt(wrong).then((a) => (answer = a));
    await tick();
    assert.equal(answer, undefined);
    assert.deepEqual(fake.asked, [WRONG_PASSWORD_DELAY_MS]);

    await fake.end();
    assert.equal(answer, 'wrong');
  });

  it('looks at one password at a time, in the order they came', async () => {
    const fake = fakeWait();
    const attempt = createLoginThrottle(fake.wait);
    const looked: string[] = [];
    const answers: string[] = [];
    for (const [name, isRight] of [
      ['first', false],
      ['second', false],
      ['third', true],
    ] as const) {
      void attempt(() => (looked.push(name), isRight)).then((a) =>
        answers.push(`${name} ${a}`),
      );
    }

    // The second is not even looked at while the first is being answered, so
    // sending many at once tries no more passwords.
    await tick();
    assert.deepEqual(looked, ['first']);
    await fake.end();
    assert.deepEqual(looked, ['first', 'second']);
    assert.deepEqual(answers, ['first wrong']);
    await fake.end();
    // A right password waits its turn too, then needs no delay of its own.
    assert.deepEqual(answers, ['first wrong', 'second wrong', 'third right']);
  });

  it('refuses at once, unlooked at, when too many are waiting', async () => {
    const fake = fakeWait();
    const attempt = createLoginThrottle(fake.wait);
    const inLine = Array.from({ length: MAX_ATTEMPTS_IN_LINE }, () =>
      attempt(wrong),
    );
    let looked = false;

    assert.equal(await attempt(() => (looked = true)), 'busy');
    assert.equal(looked, false);

    // A place is free again as soon as one is answered.
    await fake.end();
    assert.equal(await inLine[0], 'wrong');
    const late = attempt(right);
    assert.equal(await attempt(right), 'busy');
    for (let i = 1; i < MAX_ATTEMPTS_IN_LINE; i++) await fake.end();
    assert.equal(await late, 'right');
    assert.equal(looked, false);
    assert.equal(await attempt(right), 'right');
  });

  it('carries on after a check that throws', async () => {
    const attempt = createLoginThrottle(fakeWait().wait);

    await assert.rejects(
      attempt(() => {
        throw new Error('broken');
      }),
      /broken/,
    );
    assert.equal(await attempt(right), 'right');
  });
});
