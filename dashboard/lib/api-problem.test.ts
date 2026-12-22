import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeApiProblem } from './api-problem.ts';

describe('describeApiProblem', () => {
  it('says the API could not be reached, with the reason, for status 0', () => {
    const problem = describeApiProblem(
      0,
      "Can't reach the Hookrelay API at http://localhost:3000.",
    );

    assert.equal(problem.title, "Can't get an answer from the API");
    assert.equal(
      problem.detail,
      "Can't reach the Hookrelay API at http://localhost:3000.",
    );
    assert.match(problem.hint, /HOOKRELAY_API_URL/);
  });

  it('names the setting to fix for a 401, and never shows a key', () => {
    const problem = describeApiProblem(401, 'Invalid API key');

    assert.equal(problem.title, 'The API refused the dashboard’s key');
    assert.match(problem.hint, /HOOKRELAY_API_KEY/);
    assert.doesNotMatch(
      `${problem.title} ${problem.detail} ${problem.hint}`,
      /hr_/,
    );
  });

  it('shows the status and the API’s message for anything else', () => {
    const problem = describeApiProblem(503, 'Service Unavailable');

    assert.equal(problem.title, 'The API answered 503');
    assert.equal(problem.detail, 'Service Unavailable');
  });
});
