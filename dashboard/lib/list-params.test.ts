import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseListParams } from './list-params.ts';

describe('parseListParams', () => {
  it('reads the type, the status and the cursor', () => {
    assert.deepEqual(
      parseListParams({ type: 'order.paid', status: 'FAILED', cursor: 'abc' }),
      {
        type: 'order.paid',
        typeInvalid: false,
        status: 'FAILED',
        cursor: 'abc',
      },
    );
  });

  // Next gives a page `?type=a&type=b` as ['a', 'b'], although the page types
  // it as a string, and the API used to get "a,b".
  it('takes the first value of a param that is repeated', () => {
    assert.deepEqual(
      parseListParams({
        type: ['a', 'b'],
        status: ['FAILED', 'PENDING'],
        cursor: ['c1', 'c2'],
      }),
      { type: 'a', typeInvalid: false, status: 'FAILED', cursor: 'c1' },
    );
  });

  it('treats a missing or empty param as not set', () => {
    const notSet = {
      type: undefined,
      typeInvalid: false,
      status: undefined,
      cursor: undefined,
    };
    assert.deepEqual(parseListParams({}), notSet);
    assert.deepEqual(
      parseListParams({ type: '', status: '', cursor: '' }),
      notSet,
    );
  });

  describe('type', () => {
    // The API's rule, EVENT_TYPE_PATTERN: ^[a-zA-Z0-9_.-]{1,100}$
    it('accepts what the API accepts', () => {
      for (const type of [
        'order.paid',
        'a',
        'Order_Paid-2',
        '0',
        '.',
        '-',
        '_',
        'a'.repeat(100),
      ]) {
        assert.equal(parseListParams({ type }).typeInvalid, false, type);
      }
    });

    it('flags what the API refuses, and keeps it as it was typed', () => {
      for (const type of [
        'order paid', // a space: the example from the issue
        ' order.paid',
        'order.paid ',
        'a,b',
        'a/b',
        'a:b',
        'a*',
        'order.paid\n',
        'tab\there',
        'é',
        'a'.repeat(101),
      ]) {
        const params = parseListParams({ type });
        assert.equal(params.typeInvalid, true, JSON.stringify(type));
        assert.equal(params.type, type);
      }
    });

    // The first value is the one the page uses, so it is the one that counts.
    it('judges a repeated type by its first value', () => {
      assert.equal(
        parseListParams({ type: ['ok', 'not ok'] }).typeInvalid,
        false,
      );
      assert.equal(
        parseListParams({ type: ['not ok', 'ok'] }).typeInvalid,
        true,
      );
    });
  });

  // The API's cursor is opaque: the dashboard hands it back and the API judges
  // it, so nothing here may touch it or mind what it contains.
  it('hands the cursor on untouched', () => {
    for (const cursor of [
      'MTc5NzI0NTA1MDEyMzpjYWJjMTIz',
      'garbage',
      'a+b/c=d&e f%20g',
      'é',
    ]) {
      const params = parseListParams({ cursor });
      assert.equal(params.cursor, cursor);
      assert.equal(params.typeInvalid, false);
    }
  });
});
