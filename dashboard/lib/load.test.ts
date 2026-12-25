import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { newRequest, sendsToLogin } from '../test/fake-next.ts';
import { api } from './api.ts';
import { orBadRequest, orNotFound, orNull } from './load.ts';

const realFetch = globalThis.fetch;

beforeEach(() => {
  process.env.HOOKRELAY_API_URL = 'http://api.test';
  process.env.HOOKRELAY_API_KEY = 'key';
  delete process.env.DASHBOARD_LOGIN;
  process.env.DASHBOARD_PASSWORD = 'correct-horse-battery';
  newRequest(); // no cookie
  globalThis.fetch = (async () => Response.json({})) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

// Each of these catches errors around an API call, and the way to the login page
// is an error too: catching it would show a failure instead of the login.
describe('a call that sends you to the login page', () => {
  for (const [name, wrap] of Object.entries({
    orNotFound,
    orNull,
    orBadRequest,
  })) {
    it(`gets through ${name}`, async () => {
      await assert.rejects(wrap(api.getEvent('evt1')), sendsToLogin);
    });
  }
});
