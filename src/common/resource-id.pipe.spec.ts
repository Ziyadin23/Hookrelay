import { NotFoundException } from '@nestjs/common';
import { ResourceIdPipe } from './resource-id.pipe.js';

describe('ResourceIdPipe', () => {
  const pipe = new ResourceIdPipe('Event');

  it.each([
    ['an ID as Prisma makes it (cuid)', 'cmxmuu9ih000bx2ijjc1fusxk'],
    ['all zeros', `c${'0'.repeat(24)}`],
    ['a cuid2', 'tz4a98xxat96iws9zmbrgj3a'],
    ['a UUID', '3f2504e0-4f89-11d3-9a0c-0305e82c3301'],
    ['a nanoid', 'V1StGXR8_Z5jdHi6B-myT'],
    ['a readable ID such as a test gives its rows', 'row01'],
    ['one with a prefix and dashes', `ep-c${'a'.repeat(24)}`],
    ['one character', 'x'],
    ['64 characters, the longest', 'a'.repeat(64)],
  ])('lets %s through, unchanged', (_label, id) => {
    expect(pipe.transform(id)).toBe(id);
  });

  it.each([
    ['empty', ''],
    ['65 characters, one too many', 'a'.repeat(65)],
    ['a very long string', 'a'.repeat(5000)],
    ['only a NUL', '\u0000'],
    ['with a NUL', `c${'a'.repeat(11)}\u0000${'a'.repeat(12)}`],
    ['with a trailing newline', `c${'a'.repeat(24)}\n`],
    ['with a leading space', ` c${'a'.repeat(23)}`],
    ['with a tab', `c${'a'.repeat(11)}\t${'a'.repeat(12)}`],
    ['with a dot', 'a.b'],
    ['with a slash', 'a/b'],
    ['a path', '../../etc/passwd'],
    ['with a percent sign', 'a%2Fb'],
    ['with a quote', "a'b"],
    ['an SQL fragment', "' OR 1=1 --"],
    ['with other digits (Arabic-Indic)', `c${'٠'.repeat(24)}`],
    ['non-ASCII letters', 'идентификатор'],
    ['an emoji', '🚀'],
    ['a lone surrogate', `c${'a'.repeat(23)}\ud800`],
  ])('answers 404 for an ID that is %s', (_label, id) => {
    expect(() => pipe.transform(id)).toThrow(NotFoundException);
  });

  it.each([[undefined], [null], [42], [{}], [['a']]])(
    'answers 404 for %p, which is no string at all',
    (value) => {
      expect(() => pipe.transform(value)).toThrow(NotFoundException);
    },
  );

  it('says what was not found, in the words the services use for an unknown ID', () => {
    const answer = (resource: string) => {
      try {
        new ResourceIdPipe(resource).transform('%00');
      } catch (error) {
        return (error as NotFoundException).getResponse();
      }
    };
    expect(answer('Event')).toEqual({
      statusCode: 404,
      error: 'Not Found',
      message: 'Event not found',
    });
    expect(answer('Endpoint')).toMatchObject({ message: 'Endpoint not found' });
    expect(answer('Application')).toMatchObject({
      message: 'Application not found',
    });
  });
});
