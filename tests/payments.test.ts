import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeOrder {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
  payment_status: 'PENDING' | 'PAID' | 'FAILED';
  total: string;
  items: unknown[];
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  created_at: Date;
  updated_at: Date;
  ready_at: Date | null;
  accepted_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
}

const { ordersDb, webhookEventsDb, orderEventsLog, txEvents } = vi.hoisted(() => ({
  ordersDb: new Map<string, FakeOrder>(),
  webhookEventsDb: new Map<string, { event_id: string; event_type: string; payload: unknown }>(),
  orderEventsLog: [] as Array<{
    order_id: string;
    from_status: string | null;
    to_status: string;
    actor_id: string | null;
    actor_role: string | null;
    metadata: Record<string, unknown>;
  }>,
  txEvents: [] as string[],
}));

vi.mock('../src/db/pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/pool.js')>();

  const runQuery = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO webhook_events')) {
      const [eventId, eventType, payloadJson] = params as [string, string, string];
      if (webhookEventsDb.has(eventId)) {
        return { rows: [] };
      }
      webhookEventsDb.set(eventId, {
        event_id: eventId,
        event_type: eventType,
        payload: JSON.parse(payloadJson),
      });
      return { rows: [{ event_id: eventId }] };
    }

    if (sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
      const [orderId] = params as [string];
      const order = ordersDb.get(orderId);
      return { rows: order ? [{ ...order }] : [] };
    }

    if (sql.includes("UPDATE orders") && sql.includes("SET payment_status = 'PAID'")) {
      const [orderId] = params as [string];
      const order = ordersDb.get(orderId)!;
      order.payment_status = 'PAID';
      order.updated_at = new Date();
      return { rows: [] };
    }

    if (sql.includes("UPDATE orders") && sql.includes("SET payment_status = 'FAILED'")) {
      const [orderId] = params as [string];
      const order = ordersDb.get(orderId)!;
      order.payment_status = 'FAILED';
      order.updated_at = new Date();
      return { rows: [] };
    }

    if (sql.includes('UPDATE orders') && sql.includes('SET') && sql.includes('status = $2::text')) {
      const [orderId, targetStatus] = params as [string, FakeOrder['status']];
      const order = ordersDb.get(orderId)!;
      order.status = targetStatus;
      order.updated_at = new Date();
      if (targetStatus === 'ACCEPTED') order.accepted_at = new Date();
      return { rows: [{ ...order }] };
    }

    if (sql.includes('INSERT INTO order_events')) {
      if (sql.includes("NULL, 'system'")) {
        const [orderId, status, metadataJson] = params as [string, string, string];
        orderEventsLog.push({
          order_id: orderId,
          from_status: status,
          to_status: status,
          actor_id: null,
          actor_role: 'system',
          metadata: JSON.parse(metadataJson) as Record<string, unknown>,
        });
      } else {
        const [orderId, fromStatus, toStatus, actorId, actorRole] = params as [
          string,
          string | null,
          string,
          string | null,
          string | null,
        ];
        orderEventsLog.push({
          order_id: orderId,
          from_status: fromStatus,
          to_status: toStatus,
          actor_id: actorId,
          actor_role: actorRole,
          metadata: {},
        });
      }
      return { rows: [] };
    }

    throw new Error(`Unexpected SQL in payments test mock: ${sql}`);
  };

  return {
    ...actual,
    withTransaction: async <T>(
      fn: (client: { query: typeof runQuery }) => Promise<T>,
    ): Promise<T> => {
      // Snapshot state so thrown errors accurately emulate Postgres ROLLBACK.
      const orderSnapshot = new Map(
        Array.from(ordersDb.entries()).map(([k, v]) => [k, { ...v }]),
      );
      const webhookSnapshot = new Map(webhookEventsDb);
      const eventsLength = orderEventsLog.length;

      txEvents.push('BEGIN');
      try {
        const result = await fn({ query: runQuery });
        txEvents.push('COMMIT');
        return result;
      } catch (err) {
        ordersDb.clear();
        for (const [k, v] of orderSnapshot) ordersDb.set(k, v);
        webhookEventsDb.clear();
        for (const [k, v] of webhookSnapshot) webhookEventsDb.set(k, v);
        orderEventsLog.length = eventsLength;
        txEvents.push('ROLLBACK');
        throw err;
      }
    },
  };
});

vi.mock('../src/modules/tracking/tracking.hooks.js', () => ({
  onOrderUpdated: vi.fn(async () => undefined),
  onRiderLocationUpdated: vi.fn(async () => undefined),
}));

import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { signAccessToken } from '../src/middleware/auth.js';
import { computeWebhookSignature } from '../src/modules/payments/payments.signature.js';

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const RESTAURANT_USER_ID = '22222222-2222-4222-8222-111111111111';
const RESTAURANT_ID = '22222222-2222-4222-8222-222222222222';
const ORDER_ID = '55555555-5555-4555-8555-555555555555';

const restaurantToken = signAccessToken({
  sub: RESTAURANT_USER_ID,
  role: 'restaurant',
  actorId: RESTAURANT_ID,
});

function seedOrder(overrides: Partial<FakeOrder> = {}): FakeOrder {
  const order: FakeOrder = {
    id: ORDER_ID,
    customer_id: CUSTOMER_ID,
    restaurant_id: RESTAURANT_ID,
    rider_id: null,
    status: 'PLACED',
    payment_status: 'PENDING',
    total: '24.50',
    items: [{ name: 'Paneer Roll', quantity: 2, unit_price: 12.25 }],
    pickup_lat: 28.6139,
    pickup_lng: 77.209,
    dropoff_lat: 28.625,
    dropoff_lng: 77.215,
    created_at: new Date('2026-12-22T08:00:00.000Z'),
    updated_at: new Date('2026-12-22T08:00:00.000Z'),
    ready_at: null,
    accepted_at: null,
    picked_up_at: null,
    delivered_at: null,
    ...overrides,
  };
  ordersDb.set(order.id, order);
  return order;
}

function signHeader(
  rawBody: string,
  options: { timestamp?: number; secret?: string; spaceAfterComma?: boolean } = {},
): string {
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const sig = computeWebhookSignature(timestamp, rawBody, options.secret ?? env.WEBHOOK_SECRET);
  return `t=${timestamp},${options.spaceAfterComma ? ' ' : ''}v1=${sig}`;
}

describe('M6 Signed Payment Webhook & Security Middleware', () => {
  beforeEach(() => {
    ordersDb.clear();
    webhookEventsDb.clear();
    orderEventsLog.length = 0;
    txEvents.length = 0;
    seedOrder();
  });

  it('rejects missing or malformed X-Signature headers with 401', async () => {
    const app = createApp();
    const body = JSON.stringify({
      id: 'evt_missing',
      type: 'payment.succeeded',
      data: { order_id: ORDER_ID, amount: 24.5 },
    });

    const missing = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(body);
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    const malformedHeaders = [
      'invalid',
      `t=${Math.floor(Date.now() / 1000)}`,
      `t=notanumber,v1=${'a'.repeat(64)}`,
      `t=${Math.floor(Date.now() / 1000)},v1=deadbeef`,
      `t=${Math.floor(Date.now() / 1000)},v1=${'z'.repeat(64)}`,
    ];

    for (const header of malformedHeaders) {
      const res = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', header)
        .send(body);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');
    }

    expect(webhookEventsDb.size).toBe(0);
  });

  it('rejects tampered raw body (including whitespace) and wrong secret with 401 before JSON parse', async () => {
    const app = createApp();
    const originalBody = JSON.stringify({
      id: 'evt_tamper',
      type: 'payment.succeeded',
      data: { order_id: ORDER_ID, amount: 24.5 },
    });
    const whitespaceTamperedBody = ` ${originalBody}`;

    const whitespaceMismatch = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signHeader(originalBody))
      .send(whitespaceTamperedBody);
    expect(whitespaceMismatch.status).toBe(401);
    expect(whitespaceMismatch.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    const wrongSecret = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signHeader(originalBody, { secret: 'wrong_secret' }))
      .send(originalBody);
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    // Forged non-JSON must return 401 rather than 400.
    const forgedInvalidJson = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signHeader(originalBody))
      .send('{not valid json');
    expect(forgedInvalidJson.status).toBe(401);
    expect(forgedInvalidJson.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');
  });

  it('rejects stale and future timestamps outside the 300-second replay window', async () => {
    const app = createApp();
    const body = JSON.stringify({
      id: 'evt_stale',
      type: 'payment.succeeded',
      data: { order_id: ORDER_ID, amount: 24.5 },
    });
    const now = Math.floor(Date.now() / 1000);

    const stale = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signHeader(body, { timestamp: now - 305 }))
      .send(body);
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('WEBHOOK_TIMESTAMP_EXPIRED');

    const future = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signHeader(body, { timestamp: now + 305 }))
      .send(body);
    expect(future.status).toBe(401);
    expect(future.body.error.code).toBe('WEBHOOK_TIMESTAMP_EXPIRED');
  });

  it('returns 400 INVALID_JSON or VALIDATION_ERROR for validly signed bad payloads', async () => {
    const app = createApp();

    const invalidJsonBody = '{broken';
    const invalidJsonRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signHeader(invalidJsonBody))
      .send(invalidJsonBody);
    expect(invalidJsonRes.status).toBe(400);
    expect(invalidJsonRes.body.error.code).toBe('INVALID_JSON');

    const invalidSchemaBody = JSON.stringify({
      id: '',
      type: 'payment.succeeded',
      data: { order_id: 'not-a-uuid', amount: -5 },
    });
    const invalidSchemaRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signHeader(invalidSchemaBody))
      .send(invalidSchemaBody);
    expect(invalidSchemaRes.status).toBe(400);
    expect(invalidSchemaRes.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('processes valid payment.succeeded webhook, records event metadata, and handles exact replay idempotently', async () => {
    const app = createApp();
    // Minor amount difference vs order total (24.50) should be accepted and recorded in metadata.
    const rawBody = JSON.stringify(
      {
        id: 'evt_pay_001',
        type: 'payment.succeeded',
        data: { order_id: ORDER_ID, amount: 24.49 },
      },
      null,
      2,
    );
    const sigHeader = signHeader(rawBody, { spaceAfterComma: true });

    const first = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('x-signature', sigHeader)
      .send(rawBody);

    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      received: true,
      duplicate: false,
      event_id: 'evt_pay_001',
      order_id: ORDER_ID,
      payment_status: 'PAID',
    });
    expect(ordersDb.get(ORDER_ID)?.payment_status).toBe('PAID');
    expect(ordersDb.get(ORDER_ID)?.status).toBe('PLACED');
    expect(orderEventsLog).toHaveLength(1);
    expect(orderEventsLog[0]).toEqual({
      order_id: ORDER_ID,
      from_status: 'PLACED',
      to_status: 'PLACED',
      actor_id: null,
      actor_role: 'system',
      metadata: {
        event: 'payment.succeeded',
        webhook_event_id: 'evt_pay_001',
        amount: 24.49,
      },
    });

    const replay = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sigHeader)
      .send(rawBody);

    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({
      received: true,
      duplicate: true,
      event_id: 'evt_pay_001',
    });
    expect(orderEventsLog).toHaveLength(1);
    expect(webhookEventsDb.size).toBe(1);
  });

  it('marks payment_status FAILED only when currently PENDING', async () => {
    const app = createApp();

    const failBody = JSON.stringify({
      id: 'evt_fail_001',
      type: 'payment.failed',
      data: { order_id: ORDER_ID, amount: 24.5 },
    });
    const failRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signHeader(failBody))
      .send(failBody);

    expect(failRes.status).toBe(200);
    expect(failRes.body.payment_status).toBe('FAILED');
    expect(ordersDb.get(ORDER_ID)?.payment_status).toBe('FAILED');
    expect(orderEventsLog).toHaveLength(1);

    // A late payment.failed must not downgrade an already PAID order.
    ordersDb.get(ORDER_ID)!.payment_status = 'PAID';
    const lateFailBody = JSON.stringify({
      id: 'evt_fail_002',
      type: 'payment.failed',
      data: { order_id: ORDER_ID, amount: 24.5 },
    });
    const lateFailRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signHeader(lateFailBody))
      .send(lateFailBody);

    expect(lateFailRes.status).toBe(200);
    expect(lateFailRes.body.payment_status).toBe('PAID');
    expect(ordersDb.get(ORDER_ID)?.payment_status).toBe('PAID');
    expect(orderEventsLog).toHaveLength(2);
  });

  it('rolls back webhook_events when target order is not found', async () => {
    const app = createApp();
    const missingOrderId = '99999999-9999-4999-8999-999999999999';
    const body = JSON.stringify({
      id: 'evt_missing_order',
      type: 'payment.succeeded',
      data: { order_id: missingOrderId, amount: 10 },
    });

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signHeader(body))
      .send(body);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ORDER_NOT_FOUND');
    expect(webhookEventsDb.has('evt_missing_order')).toBe(false);
    expect(txEvents).toEqual(['BEGIN', 'ROLLBACK']);
  });

  it('unblocks PLACED -> ACCEPTED after signed payment.succeeded webhook', async () => {
    const app = createApp();

    const beforePayment = await request(app)
      .post(`/api/orders/${ORDER_ID}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(beforePayment.status).toBe(409);
    expect(beforePayment.body.error.code).toBe('PAYMENT_REQUIRED');

    const webhookBody = JSON.stringify({
      id: 'evt_e2e_paid',
      type: 'payment.succeeded',
      data: { order_id: ORDER_ID, amount: 24.5 },
    });
    const webhookRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signHeader(webhookBody))
      .send(webhookBody);
    expect(webhookRes.status).toBe(200);
    expect(webhookRes.body.payment_status).toBe('PAID');

    const afterPayment = await request(app)
      .post(`/api/orders/${ORDER_ID}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(afterPayment.status).toBe(200);
    expect(afterPayment.body.status).toBe('ACCEPTED');
    expect(afterPayment.body.payment_status).toBe('PAID');
  });

  it('sets CORS and Helmet headers (with CSP disabled) and documents webhook in OpenAPI', async () => {
    const app = createApp();
    const docsRes = await request(app).get('/docs.json');

    expect(docsRes.status).toBe(200);
    expect(docsRes.headers['access-control-allow-origin']).toBe('*');
    expect(docsRes.headers['x-content-type-options']).toBe('nosniff');
    expect(docsRes.headers['content-security-policy']).toBeUndefined();
    expect(docsRes.body.paths['/api/payments/webhook']).toBeDefined();
  });
});
