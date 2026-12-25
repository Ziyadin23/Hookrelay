import {
  addRetryAfter,
  MAX_RETRY_AFTER_MS,
  parseRetryAfter,
} from './retry-after.js';

const now = Date.parse('2026-12-07T12:00:00.000Z');

describe('parseRetryAfter', () => {
  it.each([
    ['1', 1_000],
    ['60', 60_000],
    ['007', 7_000],
    ['86400', 86_400_000],
    ['2030', 2_030_000], // seconds, though Date.parse would read a year
    ['999999999', 999_999_999_000], // the cap comes later, in addRetryAfter
    ['0', 0],
  ])('reads %j as whole seconds', (value, ms) => {
    expect(parseRetryAfter(value, now)).toBe(ms);
  });

  it('reads an HTTP date as the time left until then, by our clock', () => {
    expect(parseRetryAfter('Mon, 07 Dec 2026 12:01:30 GMT', now)).toBe(90_000);
  });

  it('asks for no extra wait when the date has passed', () => {
    expect(parseRetryAfter('Sun, 06 Nov 1994 08:49:37 GMT', now)).toBe(0);
    expect(parseRetryAfter('Mon, 07 Dec 2026 12:00:00 GMT', now)).toBe(0);
  });

  it.each([
    null,
    '',
    ' ',
    'soon',
    '-3',
    '+3',
    '1.5',
    '1e3',
    '0x10',
    '60s',
    '60, 120', // two headers, as fetch joins them
    '1234567890', // ten digits
    '9'.repeat(400),
    // All of these are dates to Date.parse, and none of them to HTTP.
    '2030-01-01',
    '2026-12-07T13:00:00Z',
    'December 7, 2027',
    'Mon, 07 Dec 2027 12:00:00', // no time zone
    'Mon, 07 Dec 2027 12:00:00 CET',
    // The two obsolete HTTP formats: no current server sends them.
    'Monday, 07-Dec-27 12:00:00 GMT',
    'Mon Dec  7 12:00:00 2027',
    // The right shape, but no such time.
    'Mon, 07 Dec 2027 25:00:00 GMT',
    'Mon, 07 Foo 2027 12:00:00 GMT',
  ])('ignores %j', (value) => {
    expect(parseRetryAfter(value, now)).toBeUndefined();
  });
});

describe('addRetryAfter', () => {
  it('is our own delay when the receiver asked for nothing', () => {
    expect(addRetryAfter(3_000)).toBe(3_000);
    expect(addRetryAfter(3_000, undefined)).toBe(3_000);
    expect(addRetryAfter(3_000, 0)).toBe(3_000);
  });

  // The sum, not the longer of the two: deliveries that were all told the same
  // thing must not come back in the same instant.
  it('adds what the receiver asked for to our own jittered delay', () => {
    expect(addRetryAfter(3_000, 60_000)).toBe(63_000);
    expect(addRetryAfter(0, 60_000)).toBe(60_000); // never early
  });

  it('holds a delivery back for 24 hours at most, plus our own delay', () => {
    expect(MAX_RETRY_AFTER_MS).toBe(24 * 60 * 60 * 1000);
    expect(addRetryAfter(3_000, MAX_RETRY_AFTER_MS + 1)).toBe(
      MAX_RETRY_AFTER_MS + 3_000,
    );
    expect(addRetryAfter(3_000, 365 * MAX_RETRY_AFTER_MS)).toBe(
      MAX_RETRY_AFTER_MS + 3_000,
    );
  });
});
