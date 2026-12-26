import { validate } from 'class-validator';
import {
  CreateEndpointDto,
  UpdateEndpointDto,
} from '../endpoints/dto/endpoint.dto.js';
import { CreateEventDto, ListEventsQueryDto } from '../events/dto/event.dto.js';
import {
  IsStorableJson,
  IsStorableText,
  IsZonedDateTime,
} from './validation.js';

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

describe('IsZonedDateTime', () => {
  class Query {
    @IsZonedDateTime()
    since: unknown;
  }
  const refused = async (since: unknown) =>
    (await validate(Object.assign(new Query(), { since }))).length > 0;

  it.each([
    ['2026-12-24T10:00:00Z'],
    ['2026-12-24T10:00Z'], // seconds are optional
    ['2026-12-24T10:00:00.123456Z'],
    ['2026-12-24T15:00:00+05:00'],
    ['2026-12-24T02:00:00-08:00'],
    ['2028-02-29T00:00:00Z'],
    ['1970-01-01T00:00:00Z'],
  ])('accepts %s', async (since) => {
    expect(await refused(since)).toBe(false);
  });

  it.each([
    ['2026-12-24T10:00:00'], // no zone: it would mean the server's local time
    ['2026-12-24'],
    ['2026-12-24 10:00:00Z'],
    ['2026-12-24T10:00:00+05'],
    ['2026-12-24T10:00:00+0500'],
    ['2026-02-29T00:00:00Z'], // no such day
    ['2026-12-24T24:00:00Z'],
    ['2026-12-31T23:59:60Z'], // JavaScript has no leap second
    ['2026-12-24T10:00:00+24:00'],
    ['0001-01-01T00:00:00+05:00'], // year 0, which Postgres refuses
    ['yesterday'],
    [''],
    [1_790_000_000_000],
    [null],
    [undefined],
  ])('refuses %p', async (since) => {
    expect(await refused(since)).toBe(true);
  });
});

// People read these in the dashboard, so they give the rule in words, not as a
// regular expression.
describe('the message about an event type', () => {
  const RULE =
    'must be 1 to 100 letters (a-z, A-Z), digits, dots, underscores or hyphens';
  it.each([
    ['a new event', new CreateEventDto(), 'eventType'],
    ['the list filter', new ListEventsQueryDto(), 'eventType'],
    ['a new endpoint', new CreateEndpointDto(), 'eventTypes'],
    ['a changed endpoint', new UpdateEndpointDto(), 'eventTypes'],
  ])('says the rule for %s', async (_label, dto, property) => {
    const each = property === 'eventTypes';
    Object.assign(dto, { [property]: each ? ['has space'] : 'has space' });
    const error = (await validate(dto)).find((e) => e.property === property);
    expect(Object.values(error?.constraints ?? {})).toEqual([
      `${each ? 'each event type' : 'eventType'} ${RULE}`,
    ]);
  });
});
