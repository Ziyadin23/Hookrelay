import { validate } from 'class-validator';
import { IsStorableJson, IsStorableText } from './validation.js';

class Sample {
  @IsStorableText()
  text: unknown;

  @IsStorableJson()
  document: unknown;
}

/** The messages class-validator reports for a Sample holding these values. */
async function messagesFor(values: Partial<Sample>): Promise<string[]> {
  const errors = await validate(Object.assign(new Sample(), values));
  return errors.flatMap((error) => Object.values(error.constraints ?? {}));
}

describe('IsStorableText', () => {
  it.each([[''], ['plain'], ['emoji 🚀 and 日本語']])(
    'accepts %j',
    async (text) => {
      expect(await messagesFor({ text })).toEqual([]);
    },
  );

  it.each([
    ['a NUL', 'a\u0000b', 'a NUL character (U+0000)'],
    ['a cut-off emoji', '🚀'.slice(0, 1), 'an unpaired surrogate (U+D83D)'],
  ])('refuses %s, and names the property', async (_label, text, found) => {
    expect(await messagesFor({ text })).toEqual([
      `text contains ${found}, which cannot be stored`,
    ]);
  });

  it.each([[undefined], [null], [5], [{}], [['a\u0000']]])(
    'leaves %p to the type decorators, so a wrong type is reported only once',
    async (text) => {
      expect(await messagesFor({ text })).toEqual([]);
    },
  );
});

describe('IsStorableJson', () => {
  it('accepts a document it can store', async () => {
    expect(
      await messagesFor({ document: { a: [{ b: 'text 🚀' }], c: null } }),
    ).toEqual([]);
  });

  it('names the property and the place of a bad string', async () => {
    expect(await messagesFor({ document: { a: [{ b: 'x\u0000' }] } })).toEqual([
      'document.a[0].b contains a NUL character (U+0000), which cannot be stored',
    ]);
  });

  it('refuses a document nested too deep', async () => {
    let document: unknown = {};
    for (let level = 1; level < 65; level++) document = { a: document };
    expect(await messagesFor({ document })).toEqual([
      'document must not be nested more than 64 levels deep',
    ]);
  });

  it.each([[undefined], [null], ['a\u0000b'], [5]])(
    'leaves %p to the type decorators, so a wrong type is reported only once',
    async (document) => {
      expect(await messagesFor({ document })).toEqual([]);
    },
  );
});
