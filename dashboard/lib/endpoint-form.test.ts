import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createBody,
  EMPTY_FIELDS,
  fieldsOf,
  readFields,
  sortMessages,
  updateBody,
  type Fields,
} from './endpoint-form.ts';
import type { Endpoint } from './types.ts';

const typed = (values: Partial<Fields>): Fields => ({
  ...EMPTY_FIELDS,
  ...values,
});

const TOKEN = '123456789:AAHfiqksKZ8WmR2zSjiQ7_v4TvZ1qfa8Gc';

describe('createBody', () => {
  // Both groups of fields may be on the page (without JavaScript, or in an old
  // browser): only those of the chosen type are sent. The API refuses a `url`
  // on a Telegram endpoint.
  const everything = typed({
    url: 'https://example.com/hook',
    'telegram.botToken': TOKEN,
    'telegram.chatId': '-1001234567890',
  });

  it('sends only what an HTTP endpoint has', () => {
    assert.deepEqual(createBody('HTTP', everything), {
      type: 'HTTP',
      url: 'https://example.com/hook',
      eventTypes: [],
    });
  });

  it('sends only what a Telegram endpoint has', () => {
    assert.deepEqual(createBody('TELEGRAM', everything), {
      type: 'TELEGRAM',
      telegram: { botToken: TOKEN, chatId: '-1001234567890' },
      eventTypes: [],
    });
  });

  it('sends the description, event types and rate limit that were typed', () => {
    const body = createBody(
      'HTTP',
      typed({
        url: 'https://example.com/hook',
        description: 'Billing',
        eventTypes: 'order.paid, order.refunded  user.created,',
        rateLimitPerSecond: '20',
      }),
    );
    assert.deepEqual(body, {
      type: 'HTTP',
      url: 'https://example.com/hook',
      description: 'Billing',
      eventTypes: ['order.paid', 'order.refunded', 'user.created'],
      rateLimitPerSecond: 20,
    });
  });

  it('sends an empty URL as it is, for the API to refuse', () => {
    assert.equal(createBody('HTTP', typed({})).url, '');
  });
});

describe('the rate limit', () => {
  // The trap: Number('abc') is NaN, which JSON writes as null, and null REMOVES
  // the limit. So does Infinity.
  const notNumbers = ['abc', 'NaN', 'Infinity', '-Infinity', '1e999', '5/s'];

  it('goes as typed when it is not a number, never as null', () => {
    for (const text of notNumbers) {
      const rateLimitPerSecond = text;
      for (const body of [
        createBody('HTTP', typed({ rateLimitPerSecond })),
        updateBody(
          typed({ rateLimitPerSecond }),
          typed({ rateLimitPerSecond: '5' }),
        ),
      ]) {
        assert.equal(
          JSON.parse(JSON.stringify(body)).rateLimitPerSecond,
          text,
          text,
        );
      }
    }
  });

  it('goes as a number when it is one, also one the API will refuse', () => {
    for (const [text, number] of [
      ['20', 20],
      [' 20 ', 20],
      ['0', 0],
      ['-5', -5],
      ['2.5', 2.5],
    ] as const) {
      const body = createBody('HTTP', typed({ rateLimitPerSecond: text }));
      assert.equal(body.rateLimitPerSecond, number, text);
    }
  });

  it('is left out of a new endpoint when the field is empty or blank', () => {
    for (const text of ['', '  ']) {
      const body = createBody('HTTP', typed({ rateLimitPerSecond: text }));
      assert.ok(!('rateLimitPerSecond' in body), `"${text}"`);
    }
  });
});

describe('updateBody', () => {
  const was = typed({
    url: 'https://example.com/hook',
    description: 'Billing',
    eventTypes: 'order.paid, order.refunded',
    rateLimitPerSecond: '20',
  });

  it('sends nothing when nothing was changed', () => {
    assert.deepEqual(updateBody({ ...was }, was), {});
  });

  it('sends only what was changed', () => {
    assert.deepEqual(updateBody({ ...was, description: 'Invoices' }, was), {
      description: 'Invoices',
    });
    assert.deepEqual(updateBody({ ...was, url: 'https://example.org/' }, was), {
      url: 'https://example.org/',
    });
    assert.deepEqual(updateBody({ ...was, eventTypes: 'order.paid' }, was), {
      eventTypes: ['order.paid'],
    });
    assert.deepEqual(updateBody({ ...was, rateLimitPerSecond: '3' }, was), {
      rateLimitPerSecond: 3,
    });
  });

  it('clears an emptied description or rate limit with null', () => {
    assert.deepEqual(
      updateBody({ ...was, description: '', rateLimitPerSecond: '' }, was),
      { description: null, rateLimitPerSecond: null },
    );
  });

  it('sends emptied event types as [], which means every type', () => {
    assert.deepEqual(updateBody({ ...was, eventTypes: '' }, was), {
      eventTypes: [],
    });
  });

  const telegramWas = typed({ 'telegram.chatId': '@mychannel' });

  it('keeps the bot token and chat ID when the token is empty and the chat ID unchanged', () => {
    assert.deepEqual(updateBody({ ...telegramWas }, telegramWas), {});
  });

  it('sends a new token together with the chat ID', () => {
    assert.deepEqual(
      updateBody({ ...telegramWas, 'telegram.botToken': TOKEN }, telegramWas),
      { telegram: { botToken: TOKEN, chatId: '@mychannel' } },
    );
  });

  // The API takes both together. Sent with the empty token, it answers that the
  // token is needed. Left out, the new chat ID would be dropped without a word.
  it('sends a changed chat ID even without a token, for the API to ask for it', () => {
    assert.deepEqual(
      updateBody(
        { ...telegramWas, 'telegram.chatId': '@otherchannel' },
        telegramWas,
      ),
      { telegram: { botToken: '', chatId: '@otherchannel' } },
    );
  });
});

describe('readFields', () => {
  function form(entries: Record<string, string>): FormData {
    const data = new FormData();
    for (const [name, value] of Object.entries(entries)) {
      data.append(name, value);
    }
    return data;
  }

  it('reads the fields by the names the API gives them, the missing ones as empty', () => {
    assert.deepEqual(
      readFields(form({ url: 'https://a.test/', 'telegram.chatId': '1' })),
      typed({ url: 'https://a.test/', 'telegram.chatId': '1' }),
    );
  });

  it('reads the values a form was opened with', () => {
    assert.equal(
      readFields(form({ 'was.description': 'Old' }), 'was.').description,
      'Old',
    );
  });

  // Pasted with a space or a line break around them, these can't work.
  it('trims the URL, the bot token and the chat ID, but not the description', () => {
    const fields = readFields(
      form({
        url: ' https://a.test/ ',
        'telegram.botToken': ` ${TOKEN}\n`,
        'telegram.chatId': ' 1 ',
        description: ' indented ',
      }),
    );
    assert.equal(fields.url, 'https://a.test/');
    assert.equal(fields['telegram.botToken'], TOKEN);
    assert.equal(fields['telegram.chatId'], '1');
    assert.equal(fields.description, ' indented ');
  });

  // A browser sends every line break as CRLF. Without this, a description with a
  // line break would look changed on every save.
  it('takes CRLF and LF for the same line break', () => {
    const fields = readFields(form({ description: 'one\r\ntwo' }));
    assert.equal(fields.description, 'one\ntwo');
  });
});

describe('fieldsOf', () => {
  const endpoint: Endpoint = {
    id: 'ep1',
    type: 'HTTP',
    url: 'https://example.com/hook',
    telegramChatId: null,
    description: null,
    eventTypes: ['order.paid', 'order.refunded'],
    enabled: true,
    disabledReason: null,
    disabledAt: null,
    consecutiveFailures: 0,
    rateLimitPerSecond: null,
    createdAt: '2026-12-25T10:00:00.000Z',
  };

  it('fills the form with what the endpoint has', () => {
    assert.deepEqual(
      fieldsOf(endpoint),
      typed({
        url: 'https://example.com/hook',
        eventTypes: 'order.paid, order.refunded',
      }),
    );
    assert.deepEqual(
      fieldsOf({
        ...endpoint,
        type: 'TELEGRAM',
        url: null,
        telegramChatId: '-100',
        description: 'Ops',
        eventTypes: [],
        rateLimitPerSecond: 1,
      }),
      typed({
        'telegram.chatId': '-100',
        description: 'Ops',
        rateLimitPerSecond: '1',
      }),
    );
  });

  // Opening the form and saving must change nothing.
  it('makes values that updateBody sends nothing for', () => {
    const fields = fieldsOf(endpoint);
    assert.deepEqual(updateBody(fields, fields), {});
  });
});

describe('sortMessages', () => {
  // As the API words them (a POST /v1/endpoints with these problems).
  it('files each message under the field it starts with', () => {
    assert.deepEqual(
      sortMessages([
        'url must be shorter than or equal to 2048 characters',
        'url must be a URL address',
        'telegram.botToken must look like 123456789:AAH... (from @BotFather)',
        'telegram.chatId must be a numeric chat ID or @channelusername',
        'description must be shorter than or equal to 500 characters',
        'eventTypes must contain no more than 100 elements',
        'rateLimitPerSecond must be an integer number',
      ]),
      {
        fields: {
          url: [
            'url must be shorter than or equal to 2048 characters',
            'url must be a URL address',
          ],
          'telegram.botToken': [
            'telegram.botToken must look like 123456789:AAH... (from @BotFather)',
          ],
          'telegram.chatId': [
            'telegram.chatId must be a numeric chat ID or @channelusername',
          ],
          description: [
            'description must be shorter than or equal to 500 characters',
          ],
          eventTypes: ['eventTypes must contain no more than 100 elements'],
          rateLimitPerSecond: ['rateLimitPerSecond must be an integer number'],
        },
        rest: [],
      },
    );
  });

  it('files the message about one event type under the event types', () => {
    const message =
      'each event type must be 1 to 100 letters (a-z, A-Z), digits, dots, underscores or hyphens';
    assert.deepEqual(sortMessages([message]), {
      fields: { eventTypes: [message] },
      rest: [],
    });
  });

  it('leaves what names no field of the form for above the button', () => {
    const messages = [
      'URL resolves to a private or reserved address',
      'Port 25 is not allowed: HTTP clients refuse to connect to it',
      'telegram must be an object',
      'property bogus should not exist',
      'An application can have at most 1000 endpoints; delete one first',
      'urls are not a field',
    ];
    assert.deepEqual(sortMessages(messages), { fields: {}, rest: messages });
  });
});
