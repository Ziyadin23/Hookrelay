import { requestFingerprint } from './request-fingerprint.js';

describe('requestFingerprint', () => {
  it('is a SHA-256 hex digest', () => {
    expect(requestFingerprint('order.paid', { id: 1 })).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it('is the same for the same request', () => {
    expect(requestFingerprint('order.paid', { id: 1, tags: ['a'] })).toBe(
      requestFingerprint('order.paid', { id: 1, tags: ['a'] }),
    );
  });

  it('does not depend on key order, at any depth', () => {
    const a = {
      id: 1,
      customer: { name: 'Ada', tier: 'pro' },
      items: [{ x: 1, y: 2 }],
    };
    const b = {
      items: [{ y: 2, x: 1 }],
      customer: { tier: 'pro', name: 'Ada' },
      id: 1,
    };
    expect(requestFingerprint('order.paid', a)).toBe(
      requestFingerprint('order.paid', b),
    );
  });

  it('depends on array order', () => {
    expect(requestFingerprint('t', { items: [1, 2] })).not.toBe(
      requestFingerprint('t', { items: [2, 1] }),
    );
  });

  it('depends on the event type', () => {
    expect(requestFingerprint('order.paid', { id: 1 })).not.toBe(
      requestFingerprint('order.refunded', { id: 1 }),
    );
  });

  it('depends on payload values and types', () => {
    const base = requestFingerprint('t', { id: 1 });
    expect(requestFingerprint('t', { id: 2 })).not.toBe(base);
    expect(requestFingerprint('t', { id: '1' })).not.toBe(base);
    expect(requestFingerprint('t', { id: 1, extra: null })).not.toBe(base);
  });

  it('cannot be fooled by moving text between the type and the payload', () => {
    expect(requestFingerprint('a', { b: 1 })).not.toBe(
      requestFingerprint('a{"b":1}', {}),
    );
  });
});
