import { ENDPOINT_DISABLED_EVENT_TYPE, isSubscribed } from './subscription.js';

describe('isSubscribed', () => {
  it.each([
    [[], 'order.paid', true],
    [['order.paid'], 'order.paid', true],
    [['order.refunded', 'order.paid'], 'order.paid', true],
    [['order.refunded'], 'order.paid', false],
    // A type is matched whole, never as a pattern or a prefix.
    [['order.paid'], 'order', false],
    [['order'], 'order.paid', false],
    [['order.*'], 'order.paid', false],
    [['Order.Paid'], 'order.paid', false],
  ])('eventTypes %j, event %s: %s', (eventTypes, eventType, expected) => {
    expect(isSubscribed(eventTypes, eventType)).toBe(expected);
  });

  describe(ENDPOINT_DISABLED_EVENT_TYPE, () => {
    it.each([
      [[], false], // "all types" leaves it out
      [['order.paid'], false],
      [[ENDPOINT_DISABLED_EVENT_TYPE], true],
      [['order.paid', ENDPOINT_DISABLED_EVENT_TYPE], true],
    ])('eventTypes %j: %s', (eventTypes, expected) => {
      expect(isSubscribed(eventTypes, ENDPOINT_DISABLED_EVENT_TYPE)).toBe(
        expected,
      );
    });
  });
});
