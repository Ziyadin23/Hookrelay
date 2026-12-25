import {
  formatTelegramMessage,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  telegramRetryAfterMs,
  telegramSendMessage,
} from './telegram.js';

const event = {
  id: 'evt_1',
  eventType: 'order.paid',
  payload: { orderId: 1001, amount: 4999 },
  createdAt: new Date('2026-12-07T12:00:00.000Z'),
};

describe('formatTelegramMessage', () => {
  it('shows type, id, time and the pretty-printed payload', () => {
    expect(formatTelegramMessage(event)).toBe(
      [
        '🔔 order.paid',
        'id: evt_1',
        'at: 2026-12-07T12:00:00.000Z',
        '',
        '{',
        '  "orderId": 1001,',
        '  "amount": 4999',
        '}',
      ].join('\n'),
    );
  });

  it("truncates to Telegram's 4096-character limit and says so", () => {
    const text = formatTelegramMessage({
      ...event,
      payload: { blob: 'x'.repeat(10_000) },
    });
    expect(text).toHaveLength(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(text.endsWith('… (truncated)')).toBe(true);
  });

  it('never cuts an emoji in half', () => {
    // Shift the cut point by one unit each time, so it lands on both halves.
    for (const pad of ['', 'x']) {
      const text = formatTelegramMessage({
        ...event,
        payload: { blob: pad + '😀'.repeat(3000) },
      });
      expect(text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
      // No high surrogate without a low one after it, and vice versa.
      expect(text).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
      expect(text.endsWith('… (truncated)')).toBe(true);
    }
  });
});

describe('telegramSendMessage', () => {
  it('builds the Bot API sendMessage call', () => {
    const call = telegramSendMessage(
      'https://api.telegram.org/',
      '123:ABC',
      '-100200',
      event,
    );
    expect(call.url).toBe('https://api.telegram.org/bot123:ABC/sendMessage');
    expect(JSON.parse(call.body)).toEqual({
      chat_id: '-100200',
      text: formatTelegramMessage(event),
      disable_web_page_preview: true,
    });
  });
});

describe('telegramRetryAfterMs', () => {
  it('reads parameters.retry_after of a 429, in seconds', () => {
    const body =
      '{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 35","parameters":{"retry_after":35}}';
    expect(telegramRetryAfterMs(body)).toBe(35_000);
  });

  it.each([
    null,
    '',
    'Too Many Requests',
    '<html>502 Bad Gateway</html>',
    'null',
    '35',
    '[]',
    '{"ok":false}',
    '{"parameters":null}',
    '{"parameters":{"retry_after":"35"}}',
    '{"parameters":{"retry_after":-1}}',
    '{"parameters":{"retry_after":1.5}}',
    '{"parameters":{"retry_after":1e999}}', // parses to Infinity
    // Cut off: we only keep the first 1 KB of a response.
    '{"ok":false,"parameters":{"retry_after":35},"description":"Too Ma',
  ])('ignores %j', (body) => {
    expect(telegramRetryAfterMs(body)).toBeUndefined();
  });
});
