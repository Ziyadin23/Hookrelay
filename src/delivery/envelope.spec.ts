import { buildRequestBody } from './envelope.js';

describe('buildRequestBody', () => {
  it('wraps the payload in an {id, type, timestamp, data} envelope', () => {
    const body = buildRequestBody({
      id: 'evt_1',
      eventType: 'order.paid',
      payload: { orderId: 7, items: [1, 2] },
      createdAt: new Date('2026-12-07T12:00:00.000Z'),
    });
    expect(JSON.parse(body)).toEqual({
      id: 'evt_1',
      type: 'order.paid',
      timestamp: '2026-12-07T12:00:00.000Z',
      data: { orderId: 7, items: [1, 2] },
    });
  });
});
