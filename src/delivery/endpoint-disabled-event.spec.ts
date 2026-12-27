import { EndpointType } from '../generated/prisma/enums.js';
import { endpointDisabledPayload } from './endpoint-disabled-event.js';

const endpoint = {
  id: 'ep_1',
  applicationId: 'app_1',
  type: EndpointType.HTTP,
  url: 'https://example.com/webhooks',
  telegramChatId: null,
  description: 'Warehouse',
};
const disabledAt = new Date('2026-12-27T12:00:00.000Z');

const destinationFor = (url: string) =>
  endpointDisabledPayload({ ...endpoint, url }, 'why', disabledAt).destination;

describe('endpointDisabledPayload', () => {
  it('says which endpoint, where it sends, why and when', () => {
    expect(endpointDisabledPayload(endpoint, 'why', disabledAt)).toEqual({
      endpointId: 'ep_1',
      destination: 'https://example.com/webhooks',
      description: 'Warehouse',
      reason: 'why',
      disabledAt: '2026-12-27T12:00:00.000Z',
    });
  });

  // Where a token may be. The event goes to another place than the webhooks do.
  it.each([
    ['https://example.com/hook?token=s3cret', 'https://example.com/hook'],
    ['https://user:s3cret@example.com/hook', 'https://example.com/hook'],
    ['https://s3cret@example.com/hook', 'https://example.com/hook'],
    ['https://example.com/hook#s3cret', 'https://example.com/hook'],
    ['http://example.com:8080/a/b', 'http://example.com:8080/a/b'],
    ['https://example.com?token=s3cret', 'https://example.com/'],
  ])('of %s keeps %s', (url, destination) => {
    expect(destinationFor(url)).toBe(destination);
  });

  // Saved before such URLs were refused. Better nothing than the whole text.
  it.each(['https://[fe80::1%25eth0]/x?token=s3cret', 'not a url'])(
    'has no destination for %s, which cannot be taken apart',
    (url) => {
      expect(destinationFor(url)).toBeNull();
    },
  );

  it('names the chat of a Telegram endpoint', () => {
    const chat = {
      ...endpoint,
      type: EndpointType.TELEGRAM,
      url: null,
      telegramChatId: '-1001234567890',
      description: null,
    };
    expect(endpointDisabledPayload(chat, 'why', disabledAt)).toMatchObject({
      destination: '-1001234567890',
      description: null,
    });
  });
});
