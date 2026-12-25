import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockClientQuery, mockQuery, mockOnOrderReady, mockTxLog } = vi.hoisted(() => ({
  mockClientQuery: vi.fn(),
  mockQuery: vi.fn(),
  mockOnOrderReady: vi.fn<(orderId: string) => Promise<void>>(),
  mockTxLog: [] as string[],
}));

vi.mock('../src/db/pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/pool.js')>();
  return {
    ...actual,
    query: (...args: unknown[]) => mockQuery(...args),
    withTransaction: async <T>(
      fn: (client: { query: typeof mockClientQuery }) => Promise<T>,
    ): Promise<T> => {
      mockTxLog.push('BEGIN');
      try {
        const result = await fn({ query: mockClientQuery });
        mockTxLog.push('COMMIT');
        return result;
      } catch (err) {
        mockTxLog.push('ROLLBACK');
        throw err;
      }
    },
  };
});

vi.mock('../src/modules/dispatch/dispatch.hooks.js', () => ({
  onOrderReady: async (orderId: string) => {
    mockTxLog.push('ON_ORDER_READY');
    await mockOnOrderReady(orderId);
  },
}));

vi.mock('../src/modules/tracking/tracking.hooks.js', () => ({
  onOrderUpdated: vi.fn(async () => undefined),
  onRiderLocationUpdated: vi.fn(async () => undefined),
}));

vi.mock('../src/modules/riders/riders.geo.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/modules/riders/riders.geo.js')>();
  return {
    ...actual,
    removeRiderActiveOrder: vi.fn(async () => undefined),
  };
});

import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/middleware/auth.js';
import { hashOrderPayload } from '../src/modules/orders/orders.service.js';

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUSTOMER_ID = '11111111-1111-4111-8111-999999999999';
const RESTAURANT_USER_ID = '22222222-2222-4222-8222-111111111111';
const RESTAURANT_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_RESTAURANT_ID = '22222222-2222-4222-8222-999999999999';
const RIDER_USER_ID = '33333333-3333-4333-8333-111111111111';
const RIDER_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_RIDER_ID = '33333333-3333-4333-8333-999999999999';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const ORDER_ID = '55555555-5555-4555-8555-555555555555';

const customerToken = signAccessToken({ sub: CUSTOMER_ID, role: 'customer', actorId: CUSTOMER_ID });
const otherCustomerToken = signAccessToken({
  sub: OTHER_CUSTOMER_ID,
  role: 'customer',
  actorId: OTHER_CUSTOMER_ID,
});
const restaurantToken = signAccessToken({
  sub: RESTAURANT_USER_ID,
  role: 'restaurant',
  actorId: RESTAURANT_ID,
});
const otherRestaurantToken = signAccessToken({
  sub: '22222222-2222-4222-8222-888888888888',
  role: 'restaurant',
  actorId: OTHER_RESTAURANT_ID,
});
const riderToken = signAccessToken({ sub: RIDER_USER_ID, role: 'rider', actorId: RIDER_ID });
const otherRiderToken = signAccessToken({
  sub: '33333333-3333-4333-8333-888888888888',
  role: 'rider',
  actorId: OTHER_RIDER_ID,
});
const adminToken = signAccessToken({ sub: ADMIN_ID, role: 'admin', actorId: ADMIN_ID });

function makeOrderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID,
    customer_id: CUSTOMER_ID,
    restaurant_id: RESTAURANT_ID,
    rider_id: null,
    status: 'PLACED',
    payment_status: 'PENDING',
    total: '24.50',
    items: [{ name: 'Margherita Pizza', quantity: 2, unit_price: 12.25 }],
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
}

describe('M2 Orders lifecycle and idempotency', () => {
  beforeEach(() => {
    mockClientQuery.mockReset();
    mockQuery.mockReset();
    mockOnOrderReady.mockReset();
    mockOnOrderReady.mockResolvedValue(undefined);
    mockTxLog.length = 0;
  });

  describe('POST /api/orders', () => {
    it('rejects unauthenticated callers and non-customer/admin roles', async () => {
      const app = createApp();

      const unauth = await request(app).post('/api/orders').send({
        restaurant_id: RESTAURANT_ID,
        total: 15,
      });
      expect(unauth.status).toBe(401);

      const asRider = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${riderToken}`)
        .send({ restaurant_id: RESTAURANT_ID, total: 15 });
      expect(asRider.status).toBe(403);
      expect(asRider.body.error.code).toBe('FORBIDDEN');

      const asRestaurant = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${restaurantToken}`)
        .send({ restaurant_id: RESTAURANT_ID, total: 15 });
      expect(asRestaurant.status).toBe(403);
    });

    it('validates payloads and Idempotency-Key length', async () => {
      const app = createApp();

      const empty = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ restaurant_id: RESTAURANT_ID });
      expect(empty.status).toBe(400);
      expect(empty.body.error.code).toBe('VALIDATION_ERROR');

      const unpricedItem = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          restaurant_id: RESTAURANT_ID,
          items: [{ name: 'Burger', qty: 1 }],
        });
      expect(unpricedItem.status).toBe(400);

      const partialDropoff = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          restaurant_id: RESTAURANT_ID,
          total: 12,
          dropoff_lat: 28.62,
        });
      expect(partialDropoff.status).toBe(400);

      const longKey = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', 'k'.repeat(256))
        .send({ restaurant_id: RESTAURANT_ID, total: 12 });
      expect(longKey.status).toBe(400);
    });

    it('creates an order with computed numeric total, initial event, and restaurant pickup coords', async () => {
      const createdRow = makeOrderRow();
      mockClientQuery
        .mockResolvedValueOnce({ rows: [{ id: RESTAURANT_ID, lat: 28.6139, lng: 77.209 }] })
        .mockResolvedValueOnce({ rows: [createdRow] })
        .mockResolvedValueOnce({ rows: [] });

      const app = createApp();
      const res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          restaurant_id: RESTAURANT_ID,
          items: [{ name: 'Margherita Pizza', quantity: 2, unit_price: 12.25 }],
          dropoff: { lat: 28.625, lng: 77.215 },
        });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        id: ORDER_ID,
        status: 'PLACED',
        payment_status: 'PENDING',
        customer_id: CUSTOMER_ID,
        restaurant_id: RESTAURANT_ID,
        total: 24.5,
        pickup_lat: 28.6139,
        pickup_lng: 77.209,
        dropoff_lat: 28.625,
        dropoff_lng: 77.215,
      });
      expect(typeof res.body.total).toBe('number');
      expect(mockClientQuery.mock.calls[1]?.[1]?.[2]).toBe(24.5);
      expect(mockClientQuery.mock.calls[2]?.[0]).toContain('INSERT INTO order_events');
    });

    it('accepts flexible qty/price items, flat dropoff coords, and minimal total-only payloads', async () => {
      mockClientQuery
        .mockResolvedValueOnce({ rows: [{ id: RESTAURANT_ID, lat: 12.97, lng: 77.59 }] })
        .mockResolvedValueOnce({
          rows: [
            makeOrderRow({
              total: '19.98',
              items: [{ name: 'Dosa', quantity: 2, unit_price: 9.99 }],
              pickup_lat: 12.97,
              pickup_lng: 77.59,
              dropoff_lat: 12.98,
              dropoff_lng: 77.6,
            }),
          ],
        })
        .mockResolvedValueOnce({ rows: [] });

      const app = createApp();
      const flexRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          restaurant_id: RESTAURANT_ID,
          items: [{ name: 'Dosa', qty: 2, price: 9.99 }],
          dropoff_lat: 12.98,
          dropoff_lng: 77.6,
        });

      expect(flexRes.status).toBe(201);
      expect(flexRes.body.total).toBe(19.98);
      expect(mockClientQuery.mock.calls[1]?.[1]?.[2]).toBe(19.98);

      mockClientQuery.mockReset();
      mockClientQuery
        .mockResolvedValueOnce({ rows: [{ id: RESTAURANT_ID, lat: 12.97, lng: 77.59 }] })
        .mockResolvedValueOnce({
          rows: [
            makeOrderRow({
              total: '15.00',
              items: [],
              pickup_lat: 12.97,
              pickup_lng: 77.59,
              dropoff_lat: 12.98,
              dropoff_lng: 77.6,
            }),
          ],
        })
        .mockResolvedValueOnce({ rows: [] });

      const minimalRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ restaurant_id: RESTAURANT_ID, total: 15 });

      expect(minimalRes.status).toBe(201);
      expect(minimalRes.body.total).toBe(15);
      expect(mockClientQuery.mock.calls[1]?.[1]?.[6]).toBeCloseTo(12.98, 5);
      expect(mockClientQuery.mock.calls[1]?.[1]?.[7]).toBeCloseTo(77.6, 5);
    });

    it('returns 404 when restaurant does not exist', async () => {
      mockClientQuery.mockResolvedValueOnce({ rows: [] });

      const app = createApp();
      const res = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ restaurant_id: RESTAURANT_ID, total: 20 });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('RESTAURANT_NOT_FOUND');
    });

    it('replays identical order for same Idempotency-Key and normalized body without duplicating', async () => {
      const store = new Map<
        string,
        {
          key: string;
          user_id: string;
          endpoint: string;
          request_hash: string;
          status_code: number;
          response_body: unknown;
        }
      >();
      let orderInsertCount = 0;

      mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('INSERT INTO idempotency_keys')) {
          const [key, userId, endpoint, hash] = params as [string, string, string, string];
          if (store.has(key)) {
            return { rows: [] };
          }
          store.set(key, {
            key,
            user_id: userId,
            endpoint,
            request_hash: hash,
            status_code: 0,
            response_body: {},
          });
          return { rows: [{ key }] };
        }
        if (sql.includes('FROM idempotency_keys')) {
          const [key] = params as [string];
          const row = store.get(key);
          return { rows: row ? [row] : [] };
        }
        if (sql.includes('UPDATE idempotency_keys')) {
          const [key, statusCode, bodyJson] = params as [string, number, string];
          const row = store.get(key)!;
          row.status_code = statusCode;
          row.response_body = JSON.parse(bodyJson);
          return { rows: [] };
        }
        if (sql.includes('FROM restaurants')) {
          return { rows: [{ id: RESTAURANT_ID, lat: 28.6139, lng: 77.209 }] };
        }
        if (sql.includes('INSERT INTO orders')) {
          orderInsertCount += 1;
          return { rows: [makeOrderRow({ total: '24.50' })] };
        }
        if (sql.includes('INSERT INTO order_events')) {
          return { rows: [] };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      });

      const app = createApp();
      const first = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', 'idem-order-001')
        .send({
          restaurant_id: RESTAURANT_ID,
          items: [{ name: 'Margherita Pizza', quantity: 2, unit_price: 12.25 }],
          dropoff: { lat: 28.625, lng: 77.215 },
        });

      const retry = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('idempotency-key', 'idem-order-001')
        .send({
          dropoff: { lng: 77.215, lat: 28.625 },
          items: [{ unit_price: 12.25, qty: 2, name: 'Margherita Pizza' }],
          restaurant_id: RESTAURANT_ID,
        });

      expect(first.status).toBe(201);
      expect(retry.status).toBe(201);
      expect(retry.body).toEqual(first.body);
      expect(orderInsertCount).toBe(1);
    });

    it('returns 409 IDEMPOTENCY_CONFLICT when reusing key with different body or user', async () => {
      const existingHash = hashOrderPayload({
        restaurant_id: RESTAURANT_ID,
        items: [],
        total: 20,
        dropoff: null,
      });

      mockClientQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [
            {
              key: 'idem-conflict',
              user_id: CUSTOMER_ID,
              endpoint: 'POST /api/orders',
              request_hash: existingHash,
              status_code: 201,
              response_body: { id: ORDER_ID },
            },
          ],
        });

      const app = createApp();
      const diffBody = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', 'idem-conflict')
        .send({ restaurant_id: RESTAURANT_ID, total: 99 });

      expect(diffBody.status).toBe(409);
      expect(diffBody.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

      mockClientQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [
            {
              key: 'idem-conflict',
              user_id: CUSTOMER_ID,
              endpoint: 'POST /api/orders',
              request_hash: existingHash,
              status_code: 201,
              response_body: { id: ORDER_ID },
            },
          ],
        });

      const diffUser = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${otherCustomerToken}`)
        .set('Idempotency-Key', 'idem-conflict')
        .send({ restaurant_id: RESTAURANT_ID, total: 20 });

      expect(diffUser.status).toBe(409);
      expect(diffUser.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    });
  });

  describe('GET /api/orders/:id', () => {
    it('returns full order with events for authorized actors and rejects unrelated actors', async () => {
      const assignedRow = makeOrderRow({ rider_id: RIDER_ID, status: 'PICKED_UP' });
      const eventRows = [
        {
          id: '1',
          order_id: ORDER_ID,
          from_status: null,
          to_status: 'PLACED',
          actor_id: CUSTOMER_ID,
          actor_role: 'customer',
          metadata: {},
          created_at: new Date('2026-12-22T08:00:00.000Z'),
        },
      ];

      const app = createApp();

      for (const token of [customerToken, restaurantToken, riderToken, adminToken]) {
        mockQuery
          .mockResolvedValueOnce({ rows: [assignedRow] })
          .mockResolvedValueOnce({ rows: eventRows });

        const res = await request(app)
          .get(`/api/orders/${ORDER_ID}`)
          .set('Authorization', `Bearer ${token}`);

        expect(res.status).toBe(200);
        expect(res.body.total).toBe(24.5);
        expect(res.body.events).toHaveLength(1);
        expect(res.body.events[0].id).toBe(1);
      }

      for (const token of [otherCustomerToken, otherRestaurantToken, otherRiderToken]) {
        mockQuery.mockResolvedValueOnce({ rows: [assignedRow] });

        const res = await request(app)
          .get(`/api/orders/${ORDER_ID}`)
          .set('Authorization', `Bearer ${token}`);

        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      }

      mockQuery.mockResolvedValueOnce({ rows: [] });
      const missing = await request(app)
        .get(`/api/orders/${ORDER_ID}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(missing.status).toBe(404);
      expect(missing.body.error.code).toBe('ORDER_NOT_FOUND');
    });
  });

  describe('POST /api/orders/:id/status', () => {
    it('rejects PLACED -> ACCEPTED when payment_status is not PAID', async () => {
      mockClientQuery.mockResolvedValueOnce({
        rows: [makeOrderRow({ status: 'PLACED', payment_status: 'PENDING' })],
      });

      const app = createApp();
      const res = await request(app)
        .post(`/api/orders/${ORDER_ID}/status`)
        .set('Authorization', `Bearer ${restaurantToken}`)
        .send({ status: 'ACCEPTED' });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error: {
          code: 'PAYMENT_REQUIRED',
          message: 'Order must be paid before the restaurant can accept it',
        },
      });
    });

    it('runs the full valid lifecycle, fires onOrderReady after commit, and decrements active_orders on DELIVERED', async () => {
      const app = createApp();

      // 1. PLACED -> ACCEPTED
      mockClientQuery
        .mockResolvedValueOnce({
          rows: [makeOrderRow({ status: 'PLACED', payment_status: 'PAID' })],
        })
        .mockResolvedValueOnce({
          rows: [
            makeOrderRow({
              status: 'ACCEPTED',
              payment_status: 'PAID',
              accepted_at: new Date('2026-12-22T08:01:00.000Z'),
            }),
          ],
        })
        .mockResolvedValueOnce({ rows: [] });

      const accepted = await request(app)
        .post(`/api/orders/${ORDER_ID}/status`)
        .set('Authorization', `Bearer ${restaurantToken}`)
        .send({ status: 'ACCEPTED' });
      expect(accepted.status).toBe(200);
      expect(accepted.body.status).toBe('ACCEPTED');
      expect(accepted.body.total).toBe(24.5);
      expect(accepted.body.accepted_at).toBe('2026-12-22T08:01:00.000Z');

      // 2. ACCEPTED -> READY
      mockTxLog.length = 0;
      mockClientQuery
        .mockResolvedValueOnce({
          rows: [makeOrderRow({ status: 'ACCEPTED', payment_status: 'PAID' })],
        })
        .mockResolvedValueOnce({
          rows: [
            makeOrderRow({
              status: 'READY',
              payment_status: 'PAID',
              ready_at: new Date('2026-12-22T08:05:00.000Z'),
            }),
          ],
        })
        .mockResolvedValueOnce({ rows: [] });

      const ready = await request(app)
        .post(`/api/orders/${ORDER_ID}/status`)
        .set('Authorization', `Bearer ${restaurantToken}`)
        .send({ status: 'READY' });
      expect(ready.status).toBe(200);
      expect(ready.body.status).toBe('READY');
      expect(mockOnOrderReady).toHaveBeenCalledWith(ORDER_ID);
      expect(mockTxLog).toEqual(['BEGIN', 'COMMIT', 'ON_ORDER_READY']);

      // 3. READY -> PICKED_UP fails if rider_id is null
      mockClientQuery.mockResolvedValueOnce({
        rows: [makeOrderRow({ status: 'READY', payment_status: 'PAID', rider_id: null })],
      });
      const unassigned = await request(app)
        .post(`/api/orders/${ORDER_ID}/status`)
        .set('Authorization', `Bearer ${riderToken}`)
        .send({ status: 'PICKED_UP' });
      expect(unassigned.status).toBe(409);
      expect(unassigned.body.error.code).toBe('RIDER_NOT_ASSIGNED');

      // 4. READY -> PICKED_UP succeeds for assigned rider
      mockClientQuery
        .mockResolvedValueOnce({
          rows: [makeOrderRow({ status: 'READY', payment_status: 'PAID', rider_id: RIDER_ID })],
        })
        .mockResolvedValueOnce({
          rows: [
            makeOrderRow({
              status: 'PICKED_UP',
              payment_status: 'PAID',
              rider_id: RIDER_ID,
              picked_up_at: new Date('2026-12-22T08:10:00.000Z'),
            }),
          ],
        })
        .mockResolvedValueOnce({ rows: [] });

      const pickedUp = await request(app)
        .post(`/api/orders/${ORDER_ID}/status`)
        .set('Authorization', `Bearer ${riderToken}`)
        .send({ status: 'PICKED_UP' });
      expect(pickedUp.status).toBe(200);
      expect(pickedUp.body.status).toBe('PICKED_UP');

      // 5. PICKED_UP -> DELIVERED locks rider and decrements active_orders safely
      mockClientQuery
        .mockResolvedValueOnce({
          rows: [
            makeOrderRow({ status: 'PICKED_UP', payment_status: 'PAID', rider_id: RIDER_ID }),
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            makeOrderRow({
              status: 'DELIVERED',
              payment_status: 'PAID',
              rider_id: RIDER_ID,
              delivered_at: new Date('2026-12-22T08:25:00.000Z'),
            }),
          ],
        })
        .mockResolvedValueOnce({ rows: [{ id: RIDER_ID }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] });

      const delivered = await request(app)
        .post(`/api/orders/${ORDER_ID}/status`)
        .set('Authorization', `Bearer ${riderToken}`)
        .send({ status: 'DELIVERED' });
      expect(delivered.status).toBe(200);
      expect(delivered.body.status).toBe('DELIVERED');
      expect(mockClientQuery.mock.calls.some((call) => String(call[0]).includes('FROM riders WHERE id = $1 FOR UPDATE'))).toBe(true);
      expect(
        mockClientQuery.mock.calls.some((call) =>
          String(call[0]).includes('GREATEST(active_orders - 1, 0)'),
        ),
      ).toBe(true);
    });

    it('cancels pending rider offers and decrements active_orders on READY -> CANCELLED', async () => {
      mockClientQuery
        .mockResolvedValueOnce({
          rows: [makeOrderRow({ status: 'READY', payment_status: 'PAID', rider_id: RIDER_ID })],
        })
        .mockResolvedValueOnce({
          rows: [makeOrderRow({ status: 'CANCELLED', payment_status: 'PAID', rider_id: RIDER_ID })],
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: RIDER_ID }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] });

      const app = createApp();
      const res = await request(app)
        .post(`/api/orders/${ORDER_ID}/status`)
        .set('Authorization', `Bearer ${restaurantToken}`)
        .send({ status: 'CANCELLED' });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('CANCELLED');
      expect(
        mockClientQuery.mock.calls.some((call) =>
          String(call[0]).includes("UPDATE rider_offers") && String(call[0]).includes("CANCELLED"),
        ),
      ).toBe(true);
      expect(
        mockClientQuery.mock.calls.some((call) =>
          String(call[0]).includes('GREATEST(active_orders - 1, 0)'),
        ),
      ).toBe(true);
    });

    it('rejects illegal transitions and unauthorized actors cleanly', async () => {
      const app = createApp();

      const illegalCases: Array<[string, string]> = [
        ['PLACED', 'READY'],
        ['PLACED', 'DELIVERED'],
        ['PICKED_UP', 'CANCELLED'],
        ['DELIVERED', 'CANCELLED'],
        ['READY', 'ACCEPTED'],
      ];

      for (const [fromStatus, toStatus] of illegalCases) {
        mockClientQuery.mockResolvedValueOnce({
          rows: [makeOrderRow({ status: fromStatus, payment_status: 'PAID', rider_id: RIDER_ID })],
        });

        const res = await request(app)
          .post(`/api/orders/${ORDER_ID}/status`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ status: toStatus });

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('ILLEGAL_STATE_TRANSITION');
      }

      // Customer cannot accept own order
      mockClientQuery.mockResolvedValueOnce({
        rows: [makeOrderRow({ status: 'PLACED', payment_status: 'PAID' })],
      });
      const customerAccept = await request(app)
        .post(`/api/orders/${ORDER_ID}/status`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'ACCEPTED' });
      expect(customerAccept.status).toBe(403);
      expect(customerAccept.body.error.code).toBe('FORBIDDEN');

      // Other restaurant cannot mark READY
      mockClientQuery.mockResolvedValueOnce({
        rows: [makeOrderRow({ status: 'ACCEPTED', payment_status: 'PAID' })],
      });
      const wrongRestaurant = await request(app)
        .post(`/api/orders/${ORDER_ID}/status`)
        .set('Authorization', `Bearer ${otherRestaurantToken}`)
        .send({ status: 'READY' });
      expect(wrongRestaurant.status).toBe(403);

      // Unassigned rider cannot pick up order assigned to another rider
      mockClientQuery.mockResolvedValueOnce({
        rows: [makeOrderRow({ status: 'READY', payment_status: 'PAID', rider_id: RIDER_ID })],
      });
      const wrongRider = await request(app)
        .post(`/api/orders/${ORDER_ID}/status`)
        .set('Authorization', `Bearer ${otherRiderToken}`)
        .send({ status: 'PICKED_UP' });
      expect(wrongRider.status).toBe(403);

      // Owning customer CAN cancel PLACED order
      mockClientQuery
        .mockResolvedValueOnce({ rows: [makeOrderRow({ status: 'PLACED' })] })
        .mockResolvedValueOnce({ rows: [makeOrderRow({ status: 'CANCELLED' })] })
        .mockResolvedValueOnce({ rows: [] });
      const customerCancel = await request(app)
        .post(`/api/orders/${ORDER_ID}/status`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ status: 'CANCELLED' });
      expect(customerCancel.status).toBe(200);
      expect(customerCancel.body.status).toBe('CANCELLED');
    });
  });

  describe('OpenAPI docs', () => {
    it('documents all order endpoints in /docs.json', async () => {
      const app = createApp();
      const res = await request(app).get('/docs.json');

      expect(res.status).toBe(200);
      expect(Object.keys(res.body.paths)).toEqual(
        expect.arrayContaining([
          '/api/orders',
          '/api/orders/{id}',
          '/api/orders/{id}/status',
        ]),
      );
    });
  });
});
