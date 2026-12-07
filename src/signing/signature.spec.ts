import { Webhook } from 'standardwebhooks';
import { generateEndpointSecret } from './secret.js';
import {
  sign,
  verifyWebhook,
  WebhookVerificationError,
  webhookHeaders,
} from './signature.js';

describe('sign', () => {
  it('matches the published Standard Webhooks test vector', () => {
    expect(
      sign(
        'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
        'msg_p5jXN8AQM9LWM0D4loKWxJek',
        1614265330,
        '{"test": 2432232314}',
      ),
    ).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('produces exactly what the official standardwebhooks library produces', () => {
    const secret = generateEndpointSecret();
    const timestamp = new Date('2026-12-07T12:00:00Z');
    const body = JSON.stringify({ id: 'evt_1', data: { amount: 42 } });
    expect(sign(secret, 'evt_1', timestamp.getTime() / 1000, body)).toBe(
      new Webhook(secret).sign('evt_1', timestamp, body),
    );
  });
});

describe('verifyWebhook', () => {
  const secret = generateEndpointSecret();
  const body = JSON.stringify({
    id: 'evt_1',
    type: 'order.paid',
    data: { n: 1 },
  });
  const now = new Date('2026-12-07T12:00:00Z');
  const headersAt = (date: Date) => webhookHeaders(secret, 'evt_1', body, date);
  const verifyAtNow = (headers: Record<string, string>, rawBody = body) =>
    verifyWebhook(secret, headers, rawBody, { now });

  it('accepts a fresh, correctly signed request and returns the parsed body', () => {
    expect(verifyAtNow(headersAt(now))).toEqual(JSON.parse(body));
  });

  it('accepts requests signed by the official library (receivers can mix and match)', () => {
    const headers = {
      'webhook-id': 'evt_1',
      'webhook-timestamp': String(now.getTime() / 1000),
      'webhook-signature': new Webhook(secret).sign('evt_1', now, body),
    };
    expect(() => verifyAtNow(headers)).not.toThrow();
  });

  it('produces headers the official library accepts', () => {
    const headers = webhookHeaders(secret, 'evt_1', body);
    expect(new Webhook(secret).verify(body, headers)).toEqual(JSON.parse(body));
  });

  describe('replay protection', () => {
    it('accepts a timestamp just inside the 5-minute window', () => {
      const almostTooOld = new Date(now.getTime() - 299_000);
      expect(() => verifyAtNow(headersAt(almostTooOld))).not.toThrow();
    });

    it('rejects a timestamp older than 5 minutes', () => {
      const old = new Date(now.getTime() - 301_000);
      expect(() => verifyAtNow(headersAt(old))).toThrow('too old');
    });

    it('rejects a timestamp more than 5 minutes in the future', () => {
      const future = new Date(now.getTime() + 301_000);
      expect(() => verifyAtNow(headersAt(future))).toThrow('too new');
    });

    it("can't be bypassed by swapping in a fresh timestamp: it's part of what is signed", () => {
      const old = headersAt(new Date(now.getTime() - 3600_000));
      const replayed = {
        ...old,
        'webhook-timestamp': String(Math.floor(now.getTime() / 1000)),
      };
      expect(() => verifyAtNow(replayed)).toThrow('No matching signature');
    });

    it('honours a custom tolerance', () => {
      const tenSecondsOld = headersAt(new Date(now.getTime() - 10_000));
      expect(() =>
        verifyWebhook(secret, tenSecondsOld, body, {
          now,
          toleranceSeconds: 5,
        }),
      ).toThrow('too old');
    });
  });

  it('rejects a tampered body', () => {
    expect(() => verifyAtNow(headersAt(now), body.replace('1', '2'))).toThrow(
      WebhookVerificationError,
    );
  });

  it('rejects a changed webhook-id', () => {
    expect(() =>
      verifyAtNow({ ...headersAt(now), 'webhook-id': 'evt_2' }),
    ).toThrow('No matching signature');
  });

  it('rejects a signature made with a different secret', () => {
    const forged = webhookHeaders(generateEndpointSecret(), 'evt_1', body, now);
    expect(() => verifyAtNow(forged)).toThrow('No matching signature');
  });

  it.each(['webhook-id', 'webhook-timestamp', 'webhook-signature'])(
    'rejects a request without %s',
    (name) => {
      const headers: Record<string, string> = { ...headersAt(now) };
      delete headers[name];
      expect(() => verifyAtNow(headers)).toThrow('Missing required headers');
    },
  );

  it('rejects a non-numeric timestamp', () => {
    expect(() =>
      verifyAtNow({ ...headersAt(now), 'webhook-timestamp': 'yesterday' }),
    ).toThrow('Invalid timestamp');
  });

  it('accepts several signatures if one is valid (secret rotation)', () => {
    const headers = headersAt(now);
    const rotated = {
      ...headers,
      'webhook-signature': `v1,bm90LXZhbGlk v2,ignored ${headers['webhook-signature']}`,
    };
    expect(() => verifyAtNow(rotated)).not.toThrow();
  });

  it('signs with every secret passed, and either secret verifies (rotation)', () => {
    const oldSecret = generateEndpointSecret();
    const newSecret = generateEndpointSecret();
    const headers = webhookHeaders([newSecret, oldSecret], 'evt_1', body, now);
    expect(headers['webhook-signature'].split(' ')).toHaveLength(2);
    expect(() =>
      verifyWebhook(newSecret, headers, body, { now }),
    ).not.toThrow();
    expect(() =>
      verifyWebhook(oldSecret, headers, body, { now }),
    ).not.toThrow();
    expect(() =>
      verifyWebhook(generateEndpointSecret(), headers, body, { now }),
    ).toThrow();
  });

  it.each([['v1,'], ['v1'], ['garbage'], ['v2,abc']])(
    'rejects a malformed signature header %p',
    (signature) => {
      expect(() =>
        verifyAtNow({ ...headersAt(now), 'webhook-signature': signature }),
      ).toThrow('No matching signature');
    },
  );
});
