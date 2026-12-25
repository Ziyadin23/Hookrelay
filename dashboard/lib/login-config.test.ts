import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { readLoginConfig } from './login-config.ts';

const PASSWORD = 'correct-horse-battery';

const problemOf = (env: Parameters<typeof readLoginConfig>[0]) => {
  const login = readLoginConfig(env);
  assert.equal(login.state, 'setup');
  return login.state === 'setup' ? login.problem : '';
};

describe('readLoginConfig', () => {
  it('is on with a password of 12 characters or more', () => {
    for (const password of ['a'.repeat(12), PASSWORD]) {
      assert.deepEqual(readLoginConfig({ DASHBOARD_PASSWORD: password }), {
        state: 'on',
        password,
      });
    }
  });

  it('wants to be set up without a password', () => {
    assert.match(problemOf({}), /DASHBOARD_PASSWORD is not set/);
    assert.match(problemOf({ DASHBOARD_PASSWORD: '' }), /is not set/);
  });

  it('refuses a password shorter than 12 characters', () => {
    const problem = problemOf({ DASHBOARD_PASSWORD: 'a'.repeat(11) });
    assert.match(problem, /shorter than 12 characters/);
    assert.doesNotMatch(problem, /aaa/); // never repeat what was typed
  });

  it('refuses the placeholder of .env.example, however long', () => {
    const example = readFileSync(
      new URL('../.env.example', import.meta.url),
      'utf8',
    );
    const placeholder = /^DASHBOARD_PASSWORD=(.*)$/m.exec(example)?.[1];
    assert.ok(placeholder, '.env.example sets DASHBOARD_PASSWORD');
    assert.ok(placeholder.length >= 12, 'so only the check below refuses it');

    for (const password of [placeholder, `CHANGE-ME${'x'.repeat(20)}`]) {
      assert.match(
        problemOf({ DASHBOARD_PASSWORD: password }),
        /placeholder/,
        password,
      );
    }
  });

  it('is off only when DASHBOARD_LOGIN says exactly "off"', () => {
    assert.deepEqual(readLoginConfig({ DASHBOARD_LOGIN: 'off' }), {
      state: 'off',
    });
    // Off on purpose wins, also over a password.
    assert.deepEqual(
      readLoginConfig({
        DASHBOARD_LOGIN: 'off',
        DASHBOARD_PASSWORD: PASSWORD,
      }),
      { state: 'off' },
    );
  });

  it('treats any other value as a mistake, not as on or off', () => {
    for (const value of ['OFF', 'Off', ' off', 'off ', 'false', '0', 'on']) {
      const problem = problemOf({
        DASHBOARD_LOGIN: value,
        DASHBOARD_PASSWORD: PASSWORD,
      });
      assert.match(problem, /DASHBOARD_LOGIN/, value);
    }
    // The value may be a secret put in the wrong variable: it isn't repeated.
    assert.doesNotMatch(problemOf({ DASHBOARD_LOGIN: PASSWORD }), /horse/);
  });

  it('counts an empty DASHBOARD_LOGIN as not set, which keeps the login on', () => {
    // docker compose passes `${DASHBOARD_LOGIN:-}` as an empty string.
    assert.equal(
      readLoginConfig({ DASHBOARD_LOGIN: '', DASHBOARD_PASSWORD: PASSWORD })
        .state,
      'on',
    );
    assert.equal(readLoginConfig({ DASHBOARD_LOGIN: '' }).state, 'setup');
  });
});
