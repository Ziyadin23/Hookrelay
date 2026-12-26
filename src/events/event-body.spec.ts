import { BadRequestException } from '@nestjs/common';
import { CreateEventDto } from './dto/event.dto.js';
import { EventBodyPipe } from './event-body.js';

describe('EventBodyPipe', () => {
  const pipe = new EventBodyPipe();

  /** The messages of the 400 the pipe answers for `body`. */
  async function messagesFor(body: unknown): Promise<string[]> {
    const error: unknown = await pipe.transform(body).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BadRequestException);
    const { message, statusCode } = (
      error as BadRequestException
    ).getResponse() as { message: string[]; statusCode: number };
    expect(statusCode).toBe(400);
    return message;
  }

  const EVENT_TYPE_MESSAGE =
    'eventType must be 1 to 100 letters (a-z, A-Z), digits, dots, underscores or hyphens';
  const PAYLOAD_MESSAGE = 'payload must be an object';

  describe('a valid body', () => {
    it('returns a CreateEventDto', async () => {
      const dto = await pipe.transform({
        eventType: 'order.paid',
        payload: { orderId: 42 },
      });
      expect(dto).toBeInstanceOf(CreateEventDto);
      expect(dto.eventType).toBe('order.paid');
      expect(dto.payload).toEqual({ orderId: 42 });
    });

    it('hands back the payload object it was given, not a copy', async () => {
      const payload = { nested: { list: [{ a: 1 }] } };
      const dto = await pipe.transform({ eventType: 'a.b', payload });
      expect(dto.payload).toBe(payload);
      expect(dto.payload.nested).toBe(payload.nested);
    });

    it('accepts an empty payload', async () => {
      const dto = await pipe.transform({ eventType: 'a.b', payload: {} });
      expect(dto.payload).toEqual({});
    });
  });

  describe('an invalid body', () => {
    it.each([
      ['nothing at all', undefined],
      ['an empty object', {}],
      ['an array', []],
      ['an array holding an event', [{ eventType: 'a.b', payload: {} }]],
    ])('says what is missing when the body is %s', async (_label, body) => {
      expect(await messagesFor(body)).toEqual([
        EVENT_TYPE_MESSAGE,
        PAYLOAD_MESSAGE,
      ]);
    });

    it.each([
      ['missing', undefined],
      ['null', null],
      ['a string', 'hello'],
      ['a number', 5],
      ['an array', [1, 2]],
    ])('rejects a payload that is %s', async (_label, payload) => {
      expect(await messagesFor({ eventType: 'a.b', payload })).toEqual([
        PAYLOAD_MESSAGE,
      ]);
    });

    it.each([
      ['has spaces'],
      [''],
      ['x'.repeat(101)],
      [5],
      [null],
      [undefined],
    ])('rejects the event type %p', async (eventType) => {
      expect(await messagesFor({ eventType, payload: {} })).toEqual([
        EVENT_TYPE_MESSAGE,
      ]);
    });

    it('reports every problem at once', async () => {
      expect(
        await messagesFor({ eventType: 'bad type', payload: 'x', extra: 1 }),
      ).toEqual([
        'property extra should not exist',
        EVENT_TYPE_MESSAGE,
        PAYLOAD_MESSAGE,
      ]);
    });

    it('names every unknown field', async () => {
      expect(
        await messagesFor({
          eventType: 'a.b',
          payload: {},
          endpointId: 'x',
          other: 1,
        }),
      ).toEqual([
        'property endpointId should not exist',
        'property other should not exist',
      ]);
    });

    it.each(['__proto__', 'constructor', 'prototype'])(
      'treats a top-level "%s" like any other unknown field, and never assigns it',
      async (key) => {
        // JSON.parse makes it an own property; an object literal would not.
        const body = JSON.parse(
          `{"eventType":"a.b","payload":{},${JSON.stringify(key)}:{"polluted":true}}`,
        ) as unknown;
        expect(await messagesFor(body)).toEqual([
          `property ${key} should not exist`,
        ]);
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      },
    );
  });
});
