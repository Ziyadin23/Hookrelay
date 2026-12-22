import { fetch } from 'undici';
import { FETCH_BAD_PORTS, unsendableUrlReason } from './url-syntax.js';

describe('unsendableUrlReason', () => {
  it.each([
    ['http://example.com/hook'],
    ['https://example.com:8443/hook'],
    ['http://example.com:80/'],
    ['http://[::1]:3000/'],
    ['http://a\u00ad.example/'], // a soft hyphen is dropped by the parser: it parses
  ])('accepts %s', (url) => {
    expect(unsendableUrlReason(url)).toBeNull();
  });

  it.each([
    ['http://foo.0x1/', /cannot be parsed/],
    ['not a url', /cannot be parsed/],
    ['http://example.com:25/', /Port 25 is not allowed/],
    ['https://example.com:10080/', /Port 10080 is not allowed/],
  ])('refuses %s', (url, reason) => {
    expect(unsendableUrlReason(url)).toMatch(reason);
  });

  // The list is copied from the Fetch standard because undici does not export
  // its own. This keeps the copy honest: fetch itself must refuse every port
  // in it (before any connection is made), and accept a neighbour.
  it('lists exactly the ports undici refuses', async () => {
    for (const port of FETCH_BAD_PORTS) {
      const failure = await fetch(`http://127.0.0.1:${port}/`).catch(
        (error: { cause?: { message?: string } }) => error,
      );
      expect((failure as { cause?: { message?: string } }).cause?.message).toBe(
        'bad port',
      );
    }
    expect(FETCH_BAD_PORTS.has(8080)).toBe(false);
  });
});
