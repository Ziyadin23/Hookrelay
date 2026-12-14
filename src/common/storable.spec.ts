import {
  describeUnstorableText,
  findJsonProblem,
  MAX_JSON_DEPTH,
} from './storable.js';

const NUL_FOUND = 'a NUL character (U+0000)';

describe('describeUnstorableText', () => {
  it.each([
    [''],
    ['plain'],
    ['héllo'],
    ['日本語'],
    ['an emoji pair 😀 is fine'],
    ['control characters other than NUL: \u0001 \u001f \t \n'],
    ['U+FFFD is what bad bytes become: �'],
    ['line separators    '],
    ['NUL spelled out as text: \\u0000'],
  ])('finds nothing wrong with %j', (text) => {
    expect(describeUnstorableText(text)).toBeUndefined();
  });

  it.each([
    ['\u0000'],
    ['a\u0000'],
    ['\u0000b'],
    ['a\u0000b'],
    ['a\u0000\u0000'],
  ])('finds the NUL in %j', (text) => {
    expect(describeUnstorableText(text)).toBe(NUL_FOUND);
  });

  it.each([
    ['a high surrogate alone', '\ud800', 'D800'],
    ['a high surrogate at the end (a cut-off emoji)', 'ab\ud83d', 'D83D'],
    ['a low surrogate alone', 'x\udc00y', 'DC00'],
    ['a pair the wrong way round, high surrogate last', '\ude00\ud83d', 'DE00'],
    ['a pair followed by a stray low surrogate', '😀\ude00', 'DE00'],
    ['two high surrogates before a low one', '\ud83d😀', 'D83D'],
  ])('finds an unpaired surrogate: %s', (_label, text, hex) => {
    expect(describeUnstorableText(text)).toBe(
      `an unpaired surrogate (U+${hex})`,
    );
  });

  it('names the NUL when a string has both problems', () => {
    expect(describeUnstorableText('\ud800\u0000')).toBe(NUL_FOUND);
  });
});

/** `levels` objects inside each other: `{"a":{"a":{}}}` has 3. Built in a loop, so it can be far deeper than the stack. */
function nestedObjects(levels: number): Record<string, unknown> {
  let value: Record<string, unknown> = {};
  for (let level = 1; level < levels; level++) value = { a: value };
  return value;
}

/** Adds `leaf` to the innermost object of a `nestedObjects(...)`, and returns the root. */
function withLeaf(
  root: Record<string, unknown>,
  leaf: unknown,
): Record<string, unknown> {
  let innermost = root;
  while (typeof innermost.a === 'object') {
    innermost = innermost.a as Record<string, unknown>;
  }
  innermost.leaf = leaf;
  return root;
}

/** An object holding `levels - 1` arrays inside each other: `levels` containers in all. */
function objectOverArrays(levels: number): Record<string, unknown> {
  let value: unknown = [];
  for (let level = 2; level < levels; level++) value = [value];
  return { a: value };
}

describe('findJsonProblem', () => {
  describe('accepts', () => {
    it.each([
      ['an empty object', {}],
      ['an empty array', []],
      ['a string', 'text'],
      ['a number', 1.5],
      ['null', null],
      [
        'an ordinary document',
        {
          id: 1,
          name: 'Ada 😀',
          tags: ['a', 'b'],
          nested: { list: [{ ok: true, none: null }] },
          'ключ 😀': 'значение',
        },
      ],
      [
        'keys named like Object.prototype members, which JSON.parse makes own keys',
        JSON.parse(
          '{"constructor":{"prototype":{"a":1}},"toString":"x","list":[{"valueOf":"y","hasOwnProperty":null}]}',
        ),
      ],
    ])('%s', (_label, value) => {
      expect(findJsonProblem(value, 'payload')).toBeUndefined();
    });

    it('a very wide document', () => {
      const wide = { list: Array.from({ length: 100_000 }, (_, i) => i) };
      expect(findJsonProblem(wide, 'payload')).toBeUndefined();
    });
  });

  describe('nesting depth', () => {
    it('is capped at 64 levels', () => {
      expect(MAX_JSON_DEPTH).toBe(64);
    });

    it.each([
      ['objects', nestedObjects],
      ['an object over arrays', objectOverArrays],
    ])('allows 64 levels of %s and refuses 65', (_label, build) => {
      expect(findJsonProblem(build(1), 'payload')).toBeUndefined();
      expect(findJsonProblem(build(64), 'payload')).toBeUndefined();
      expect(findJsonProblem(build(65), 'payload')).toBe(
        'payload must not be nested more than 64 levels deep',
      );
    });

    it('does not count a leaf as a level: text under the 64th container is fine', () => {
      expect(
        findJsonProblem(withLeaf(nestedObjects(64), 'text'), 'payload'),
      ).toBeUndefined();
      expect(
        findJsonProblem(withLeaf(nestedObjects(64), 7), 'payload'),
      ).toBeUndefined();
    });

    it.each([
      ['objects', nestedObjects],
      ['arrays', objectOverArrays],
    ])(
      'stops at the cap instead of overflowing the stack on %s nested 200,000 levels',
      (_label, build) => {
        const value = build(200_000);
        expect(findJsonProblem(value, 'payload')).toBe(
          'payload must not be nested more than 64 levels deep',
        );
      },
    );

    it('uses the name it is given', () => {
      expect(findJsonProblem(nestedObjects(65), 'data')).toBe(
        'data must not be nested more than 64 levels deep',
      );
    });
  });

  describe('a "__proto__" key', () => {
    // JSON.parse makes it a key of the object. An object literal would set the
    // object's prototype instead, so these documents are parsed from text.
    const parse = (text: string): unknown => JSON.parse(text);

    it.each([
      ['at the top level', '{"__proto__":{"a":1},"ok":1}', 'payload'],
      ['nested', '{"a":{"b":{"__proto__":1}}}', 'payload.a.b'],
      [
        'in an object inside an array',
        '{"list":[{"fine":1},{"__proto__":[]}]}',
        'payload.list[1]',
      ],
      [
        'in an object inside an array inside an array',
        '{"list":[[{"__proto__":null}]]}',
        'payload.list[0][0]',
      ],
      ['whatever its value', '{"__proto__":"text"}', 'payload'],
    ])('is refused %s', (_label, text, where) => {
      expect(findJsonProblem(parse(text), 'payload')).toBe(
        `the key "__proto__" of ${where} is not allowed`,
      );
    });

    it('is the key that is refused, not text that merely holds the word', () => {
      const document = {
        a: '__proto__',
        list: ['__proto__'],
        __proto__x: 1,
        x__proto__: 2,
        __PROTO__: 3,
        '__proto__ ': 4,
      };
      expect(findJsonProblem(document, 'payload')).toBeUndefined();
    });
  });

  describe('a number JSON cannot hold', () => {
    // JSON.parse reads a literal that is out of range, such as 1e999, as
    // Infinity, and JSON.stringify writes Infinity as null: the receiver would
    // get another value than the one that was sent.
    it.each([
      ['at the top level', { n: Infinity }, 'payload.n'],
      ['when it is negative', { n: -Infinity }, 'payload.n'],
      ['in an array', { list: [1, 2, Infinity] }, 'payload.list[2]'],
      [
        'deep in objects and arrays',
        { a: [{ b: { c: [0, -Infinity] } }] },
        'payload.a[0].b.c[1]',
      ],
    ])('is refused %s', (_label, value, path) => {
      expect(findJsonProblem(value, 'payload')).toBe(
        `${path} is a number too large to represent`,
      );
    });

    it('is what JSON.parse makes of an out-of-range literal', () => {
      expect(findJsonProblem(JSON.parse('{"price":1e999}'), 'payload')).toBe(
        'payload.price is a number too large to represent',
      );
    });

    it.each([
      [0],
      [-0],
      [1.5],
      [-1e300],
      [Number.MAX_VALUE],
      [Number.MIN_VALUE],
      [2 ** 53 + 2],
      [JSON.parse('12345678901234567890') as number], // loses precision, but is finite
      [Number('1e-999')],
    ])('accepts the number %p, which JSON can hold', (n) => {
      expect(findJsonProblem({ n, list: [n] }, 'payload')).toBeUndefined();
    });
  });

  describe('text Postgres cannot store', () => {
    it.each([
      ['a string at the top level', 'a\u0000b', 'payload'],
      ['a value', { name: 'abc\u0000def' }, 'payload.name'],
      [
        'a value deep in objects and arrays',
        { items: [{}, {}, { name: ['x', 'y\u0000'] }] },
        'payload.items[2].name[1]',
      ],
      [
        'a value under a key that is not an identifier',
        { 'first name': { 'x-y': ['\u0000'] } },
        'payload["first name"]["x-y"][0]',
      ],
    ])('names the path of a NUL in %s', (_label, value, path) => {
      expect(findJsonProblem(value, 'payload')).toBe(
        `${path} contains ${NUL_FOUND}, which cannot be stored`,
      );
    });

    it.each([
      ['a high surrogate', { k: '\ud800' }, 'payload.k', 'D800'],
      ['a low surrogate', { a: [{ k: 'x\udc00y' }] }, 'payload.a[0].k', 'DC00'],
      ['a cut-off emoji', { k: 'text 😀'.slice(0, -1) }, 'payload.k', 'D83D'],
    ])(
      'names the path of an unpaired surrogate: %s',
      (_label, value, path, hex) => {
        expect(findJsonProblem(value, 'payload')).toBe(
          `${path} contains an unpaired surrogate (U+${hex}), which cannot be stored`,
        );
      },
    );

    it('names the key, and where it is, when the key is the problem', () => {
      expect(findJsonProblem({ a: [{ 'x\u0000y': 1 }] }, 'payload')).toBe(
        `the key "x\\u0000y" of payload.a[0] contains ${NUL_FOUND}, which cannot be stored`,
      );
      expect(findJsonProblem({ '\ud800': 1 }, 'payload')).toBe(
        'the key "\\ud800" of payload contains an unpaired surrogate (U+D800), which cannot be stored',
      );
    });

    it('reports the problem that comes first in the document', () => {
      const document = JSON.parse(
        '{"first":{"bad":"a\\u0000"},"second":{"bad":"b\\ud800"}}',
      ) as unknown;
      expect(findJsonProblem(document, 'payload')).toContain(
        'payload.first.bad',
      );
    });

    it('keeps the message short however long the path or key is', () => {
      const longKey = 'k'.repeat(10_000);
      const message = findJsonProblem(
        { [longKey]: { [longKey]: '\u0000' } },
        'payload',
      );
      expect(message?.length).toBeLessThan(500);
      expect(message).toMatch(
        /contains a NUL character \(U\+0000\), which cannot be stored$/,
      );

      const keyMessage = findJsonProblem(
        { [`${longKey}\u0000`]: 1 },
        'payload',
      );
      expect(keyMessage?.length).toBeLessThan(500);
    });

    it('finds a NUL in the innermost value of a document 64 levels deep', () => {
      const message = findJsonProblem(
        withLeaf(nestedObjects(64), '\u0000'),
        'payload',
      );
      // The path is 70 characters of ".a" and a leaf: long enough to be shortened.
      expect(message).toMatch(
        /^payload\.a\.a.*….*\.a\.leaf contains a NUL character \(U\+0000\), which cannot be stored$/,
      );
    });
  });
});
