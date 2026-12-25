import { generateEndpointSecret } from '../src/signing/secret.js';
import { webhookHeaders } from '../src/signing/signature.js';
import { createReceiver, demoEvent, isSignedBy } from './demo.js';

describe('the demo receivers check the signature', () => {
  const secret = generateEndpointSecret();
  const body = '{"id":"evt_1","type":"order.paid"}';
  const now = new Date('2026-01-01T12:00:00Z');
  const signed = webhookHeaders(secret, 'evt_1', body, now);

  it('accepts what Hookrelay signs', () => {
    expect(isSignedBy(secret, signed, body, now.getTime())).toBe(true);
  });

  it('accepts it during a secret rotation, when there are two signatures', () => {
    const both = webhookHeaders(
      [generateEndpointSecret(), secret],
      'evt_1',
      body,
      now,
    );

    expect(isSignedBy(secret, both, body, now.getTime())).toBe(true);
  });

  it.each([
    ['another secret', generateEndpointSecret(), signed, body],
    ['a changed body', secret, signed, body.replace('paid', 'free')],
    ['another event id', secret, { ...signed, 'webhook-id': 'evt_2' }, body],
    ['no signature', secret, { ...signed, 'webhook-signature': '' }, body],
    ['no headers at all', secret, {}, body],
  ])('refuses %s', (_name, key, headers, sent) => {
    expect(isSignedBy(key, headers, sent, now.getTime())).toBe(false);
  });

  it('refuses a captured request after 5 minutes', () => {
    const later = now.getTime() + 5 * 60_000 + 2000;

    expect(isSignedBy(secret, signed, body, later)).toBe(false);
  });
});

describe('what the demo receivers answer', () => {
  it('healthy: always accepts', () => {
    const answer = createReceiver('healthy', { outageUntil: 0 });

    expect([answer('a'), answer('b'), answer('a')]).toEqual([200, 200, 200]);
  });

  it('flaky: refuses every second event twice, then accepts it', () => {
    const answer = createReceiver('flaky', { outageUntil: 0 });

    expect(answer('first')).toBe(200);
    expect([answer('second'), answer('second'), answer('second')]).toEqual([
      503, 503, 200,
    ]);
    expect(answer('third')).toBe(200);
    expect(answer('fourth')).toBe(503);
  });

  it('outage: refuses everything, and works again later', () => {
    const answer = createReceiver('outage', { outageUntil: 10_000 });

    expect(answer('a', 9_999)).toBe(503);
    expect(answer('a', 10_000)).toBe(200);
  });
});

describe('the demo events', () => {
  it('cycle through four types', () => {
    const types = [0, 1, 2, 3, 4].map((n) => demoEvent(n).eventType);

    expect(types).toEqual([
      'order.paid',
      'order.shipped',
      'invoice.created',
      'user.signed_up',
      'order.paid',
    ]);
  });

  it('carry made-up data that says so', () => {
    for (const n of [0, 1, 2, 3]) {
      expect(JSON.stringify(demoEvent(n).payload)).toContain('demo_');
    }
  });
});
