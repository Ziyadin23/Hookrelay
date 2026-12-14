import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nextPageHref } from './pager.ts';

/** What the browser will send for this link: the query parameters of `href`. */
const params = (href: string) =>
  new URL(href, 'http://dashboard.test').searchParams;

describe('nextPageHref', () => {
  it('keeps the filters that are on and adds the cursor', () => {
    assert.equal(
      nextPageHref('/events', { type: 'order.paid' }, 'abc'),
      '/events?type=order.paid&cursor=abc',
    );
  });

  it('leaves out filters that are not set', () => {
    assert.equal(
      nextPageHref('/endpoints/ep_1', { status: undefined }, 'abc'),
      '/endpoints/ep_1?cursor=abc',
    );
    assert.equal(
      nextPageHref('/events', { type: '' }, 'abc'),
      '/events?cursor=abc',
    );
    assert.equal(
      nextPageHref('/endpoints', {}, 'abc'),
      '/endpoints?cursor=abc',
    );
  });

  // The API's cursor is opaque: the dashboard only hands it back. Whatever it
  // contains, the next request must carry exactly the same string.
  it('hands the cursor back untouched, whatever it contains', () => {
    for (const cursor of [
      'MTc5NzI0NTA1MDEyMzpjYWJjMTIz',
      'a+b/c=d&e f%20g?h#i',
      'é',
    ]) {
      assert.equal(
        params(nextPageHref('/endpoints', {}, cursor)).get('cursor'),
        cursor,
      );
    }
  });

  it('keeps filter values intact too', () => {
    const href = nextPageHref('/events', { type: 'a b&c=d' }, 'abc');
    assert.equal(params(href).get('type'), 'a b&c=d');
    assert.equal(params(href).get('cursor'), 'abc');
  });
});
