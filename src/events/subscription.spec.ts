import { isSubscribed } from './subscription.js';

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
});
