import { AttemptOutcome } from '../generated/prisma/enums.js';
import { classify } from './classify.js';

const { SUCCESS, RETRYABLE_FAILURE, PERMANENT_FAILURE } = AttemptOutcome;

describe('classify', () => {
  it.each([
    [200, SUCCESS],
    [201, SUCCESS],
    [204, SUCCESS],
    [299, SUCCESS],
    [500, RETRYABLE_FAILURE],
    [502, RETRYABLE_FAILURE],
    [503, RETRYABLE_FAILURE],
    [408, RETRYABLE_FAILURE],
    [429, RETRYABLE_FAILURE],
    [400, PERMANENT_FAILURE],
    [401, PERMANENT_FAILURE],
    [403, PERMANENT_FAILURE],
    [404, PERMANENT_FAILURE],
    [410, PERMANENT_FAILURE],
    [422, PERMANENT_FAILURE],
    [301, PERMANENT_FAILURE],
    [302, PERMANENT_FAILURE],
  ])('HTTP %i -> %s', (statusCode, expected) => {
    expect(classify({ statusCode })).toBe(expected);
  });

  it('treats "no response at all" (timeout, network error) as retryable', () => {
    expect(classify({ statusCode: null })).toBe(RETRYABLE_FAILURE);
  });
});
