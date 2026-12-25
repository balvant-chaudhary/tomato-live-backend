import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockClientQuery,
  mockQuery,
  mockFindNearestOnlineRiders,
  mockAddRiderActiveOrder,
  mockCancelExpireOfferJob,
  mockEnqueueDispatchOrder,
  mockOnOrderUpdated,
  txEvents,
  lockOrderLog,
} = vi.hoisted(() => ({
  mockClientQuery: vi.fn(),
  mockQuery: vi.fn(),
  mockFindNearestOnlineRiders: vi.fn(async () => []),
  mockAddRiderActiveOrder: vi.fn(async () => undefined),
  mockCancelExpireOfferJob: vi.fn(),
  mockEnqueueDispatchOrder: vi.fn(),
  mockOnOrderUpdated: vi.fn(),
  txEvents: [] as string[],
  lockOrderLog: [] as string[],
}));

vi.mock('../src/db/pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/pool.js')>();
  return {
    ...actual,
    query: (...args: unknown[]) => mockQuery(...args),
    withTransaction: async <T>(
      fn: (client: { query: typeof mockClientQuery }) => Promise<T>,
    ): Promise<T> => {
      txEvents.push('BEGIN');
      try {
        const result = await fn({ query: mockClientQuery });
        txEvents.push('COMMIT');
        return result;
      } catch (err) {
        txEvents.push('ROLLBACK');
        throw err;
      }
    },
  };
});

vi.mock('../src/modules/dispatch/dispatch.queue.js', () => ({
  DEFAULT_OFFER_EXPIRY_DELAY_MS: 30_000,
  cancelExpireOfferJob: async (offerId: string) => {
    txEvents.push('CANCEL_EXPIRE_JOB');
    await mockCancelExpireOfferJob(offerId);
  },
  enqueueDispatchOrder: async (
    orderId: string,
    attempt?: number,
    delayMs?: number,
    cascadeKey?: string,
  ) => {
    txEvents.push('ENQUEUE_DISPATCH');
    await mockEnqueueDispatchOrder(orderId, attempt, delayMs, cascadeKey);
  },
  enqueueExpireOffer: vi.fn(async () => undefined),
  startDispatchWorker: vi.fn(),
  closeDispatchQueueAndWorker: vi.fn(async () => undefined),
}));

vi.mock('../src/modules/riders/riders.geo.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/modules/riders/riders.geo.js')>();
  return {
    ...actual,
    findNearestOnlineRiders: (...args: unknown[]) => mockFindNearestOnlineRiders(...args),
    addRiderActiveOrder: (...args: unknown[]) => mockAddRiderActiveOrder(...args),
  };
});

vi.mock('../src/modules/tracking/tracking.hooks.js', () => ({
  onRiderLocationUpdated: vi.fn(async () => undefined),
  onOrderUpdated: async (orderId: string, eventType: string, payload?: Record<string, unknown>) => {
    txEvents.push('ON_ORDER_UPDATED');
    await mockOnOrderUpdated(orderId, eventType, payload);
  },
}));

vi.mock('../src/modules/dispatch/dispatch.surge.js', () => ({
  calculateZoneSurge: vi.fn(async () => ({
    surge_multiplier: 1.0,
    level: 'NORMAL',
    ready_orders: 0,
    available_riders: 5,
    radius_km: 10,
  })),
}));

import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/middleware/auth.js';
import { processDispatchOrder } from '../src/modules/dispatch/dispatch.service.js';

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const RESTAURANT_ID = '22222222-2222-4222-8222-222222222222';
const RIDER_A_USER_ID = '33333333-3333-4333-8333-111111111111';
const RIDER_A_ID = '33333333-3333-4333-8333-222222222222';
const RIDER_B_ID = '33333333-3333-4333-8333-333333333333';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const ORDER_ID = '55555555-5555-4555-8555-555555555555';
const OFFER_ID = '66666666-6666-4666-8666-666666666666';

const riderAToken = signAccessToken({ sub: RIDER_A_USER_ID, role: 'rider', actorId: RIDER_A_ID });
const customerToken = signAccessToken({ sub: CUSTOMER_ID, role: 'customer', actorId: CUSTOMER_ID });
const adminToken = signAccessToken({ sub: ADMIN_ID, role: 'admin', actorId: ADMIN_ID });

function makeOrderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID,
    customer_id: CUSTOMER_ID,
    restaurant_id: RESTAURANT_ID,
    rider_id: null,
    status: 'READY',
    payment_status: 'PAID',
    total: '42.75',
    items: [{ name: 'Biryani', quantity: 2, unit_price: 21.375 }],
    pickup_lat: 28.6139,
    pickup_lng: 77.209,
    dropoff_lat: 28.625,
    dropoff_lng: 77.215,
    created_at: new Date('2026-12-23T16:50:00.000Z'),
    updated_at: new Date('2026-12-23T16:55:00.000Z'),
    ready_at: new Date('2026-12-23T16:55:00.000Z'),
    accepted_at: new Date('2026-12-23T16:51:00.000Z'),
    picked_up_at: null,
    delivered_at: null,
    ...overrides,
  };
}

describe('M4 Part 2 Atomic Offer Acceptance & Cascade Retry Fix', () => {
  beforeEach(() => {
    mockClientQuery.mockReset();
    mockQuery.mockReset();
    mockFindNearestOnlineRiders.mockReset();
    mockFindNearestOnlineRiders.mockResolvedValue([]);
    mockAddRiderActiveOrder.mockReset();
    mockAddRiderActiveOrder.mockResolvedValue(undefined);
    mockCancelExpireOfferJob.mockReset();
    mockEnqueueDispatchOrder.mockReset();
    mockOnOrderUpdated.mockReset();
    txEvents.length = 0;
    lockOrderLog.length = 0;
    mockCancelExpireOfferJob.mockResolvedValue(undefined);
    mockEnqueueDispatchOrder.mockResolvedValue(undefined);
    mockOnOrderUpdated.mockResolvedValue(undefined);

    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM rider_offers') && sql.includes('FOR UPDATE')) {
        lockOrderLog.push('rider_offers');
      } else if (sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
        lockOrderLog.push('orders');
      } else if (sql.includes('FROM riders') && sql.includes('FOR UPDATE')) {
        lockOrderLog.push('riders');
      }
      return { rows: [] };
    });
  });

  it('enforces auth, role, ownership, UUID validation, and 404 for missing offer', async () => {
    const app = createApp();

    const unauth = await request(app).post(`/api/riders/${RIDER_A_ID}/offers/${OFFER_ID}/accept`);
    expect(unauth.status).toBe(401);

    const asCustomer = await request(app)
      .post(`/api/riders/${RIDER_A_ID}/offers/${OFFER_ID}/accept`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(asCustomer.status).toBe(403);

    const wrongRider = await request(app)
      .post(`/api/riders/${RIDER_B_ID}/offers/${OFFER_ID}/accept`)
      .set('Authorization', `Bearer ${riderAToken}`);
    expect(wrongRider.status).toBe(403);
    expect(wrongRider.body.error.code).toBe('FORBIDDEN');

    const badOfferId = await request(app)
      .post(`/api/riders/${RIDER_A_ID}/offers/not-a-uuid/accept`)
      .set('Authorization', `Bearer ${riderAToken}`);
    expect(badOfferId.status).toBe(400);
    expect(badOfferId.body.error.code).toBe('VALIDATION_ERROR');

    // No row found for offerId + riderId
    const missing = await request(app)
      .post(`/api/riders/${RIDER_A_ID}/offers/${OFFER_ID}/accept`)
      .set('Authorization', `Bearer ${riderAToken}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('OFFER_NOT_FOUND');
  });

  it('accepts offer atomically in lock order rider_offers -> orders -> riders and triggers post-commit hooks', async () => {
    mockClientQuery
      .mockImplementationOnce(async (sql: string) => {
        expect(sql).toContain('FROM rider_offers');
        expect(sql).toContain('(expires_at <= NOW()) AS is_expired');
        expect(sql).toContain('FOR UPDATE');
        lockOrderLog.push('rider_offers');
        return {
          rows: [
            {
              id: OFFER_ID,
              order_id: ORDER_ID,
              rider_id: RIDER_A_ID,
              status: 'PENDING',
              expires_at: new Date('2026-12-23T17:00:30.000Z'),
              is_expired: false,
            },
          ],
        };
      })
      .mockImplementationOnce(async (sql: string) => {
        expect(sql).toContain('FROM orders');
        expect(sql).toContain('FOR UPDATE');
        lockOrderLog.push('orders');
        return { rows: [makeOrderRow()] };
      })
      .mockImplementationOnce(async (sql: string) => {
        expect(sql).toContain('FROM riders');
        expect(sql).toContain('FOR UPDATE');
        lockOrderLog.push('riders');
        return { rows: [{ id: RIDER_A_ID, capacity: 2, active_orders: 0 }] };
      })
      .mockResolvedValueOnce({ rows: [] }) // UPDATE rider_offers -> ACCEPTED
      .mockResolvedValueOnce({
        rows: [makeOrderRow({ rider_id: RIDER_A_ID })],
      }) // UPDATE orders -> rider_id
      .mockResolvedValueOnce({
        rows: [{ active_orders: 1, capacity: 2 }],
      }) // UPDATE riders -> active_orders + 1
      .mockResolvedValueOnce({ rows: [] }); // INSERT order_events

    const app = createApp();
    const res = await request(app)
      .post(`/api/riders/${RIDER_A_ID}/offers/${OFFER_ID}/accept`)
      .set('Authorization', `Bearer ${riderAToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      accepted: true,
      offer_id: OFFER_ID,
      order: {
        id: ORDER_ID,
        status: 'READY',
        rider_id: RIDER_A_ID,
        total: 42.75,
      },
      rider: {
        id: RIDER_A_ID,
        active_orders: 1,
        capacity: 2,
      },
    });
    expect(typeof res.body.order.total).toBe('number');
    expect(lockOrderLog).toEqual(['rider_offers', 'orders', 'riders']);
    expect(txEvents).toEqual(['BEGIN', 'COMMIT', 'CANCEL_EXPIRE_JOB', 'ON_ORDER_UPDATED']);
    expect(mockAddRiderActiveOrder).toHaveBeenCalledWith(RIDER_A_ID, ORDER_ID);
    expect(mockCancelExpireOfferJob).toHaveBeenCalledWith(OFFER_ID);
    expect(mockOnOrderUpdated).toHaveBeenCalledWith(
      ORDER_ID,
      'rider_assigned',
      expect.objectContaining({
        rider_id: RIDER_A_ID,
        offer_id: OFFER_ID,
        surge_multiplier: 1.0,
      }),
    );

    const eventInsertCall = mockClientQuery.mock.calls[6];
    expect(String(eventInsertCall?.[0])).toContain('INSERT INTO order_events');
    expect(JSON.parse(String(eventInsertCall?.[1]?.[3]))).toEqual({
      event: 'rider_assigned',
      offer_id: OFFER_ID,
      rider_id: RIDER_A_ID,
      surge_multiplier: 1.0,
    });
  });

  it('commits EXPIRED, cascades dispatch, and returns 409 OFFER_EXPIRED on late accept', async () => {
    mockClientQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: OFFER_ID,
            order_id: ORDER_ID,
            rider_id: RIDER_A_ID,
            status: 'PENDING',
            expires_at: new Date('2026-12-23T16:59:00.000Z'),
            is_expired: true,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] }); // UPDATE rider_offers SET status = 'EXPIRED'

    const app = createApp();
    const res = await request(app)
      .post(`/api/riders/${RIDER_A_ID}/offers/${OFFER_ID}/accept`)
      .set('Authorization', `Bearer ${riderAToken}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');
    // Transaction MUST COMMIT so the EXPIRED status update is persisted.
    expect(txEvents).toEqual(['BEGIN', 'COMMIT', 'ENQUEUE_DISPATCH']);
    expect(mockEnqueueDispatchOrder).toHaveBeenCalledWith(ORDER_ID, 1, 0, OFFER_ID);
    expect(mockCancelExpireOfferJob).not.toHaveBeenCalled();
    expect(mockOnOrderUpdated).not.toHaveBeenCalled();
  });

  it('rejects already-expired, non-pending, already-assigned orders, and riders at capacity', async () => {
    const app = createApp();

    // Already EXPIRED
    mockClientQuery.mockResolvedValueOnce({
      rows: [
        {
          id: OFFER_ID,
          order_id: ORDER_ID,
          rider_id: RIDER_A_ID,
          status: 'EXPIRED',
          expires_at: new Date(),
          is_expired: true,
        },
      ],
    });
    const alreadyExpired = await request(app)
      .post(`/api/riders/${RIDER_A_ID}/offers/${OFFER_ID}/accept`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(alreadyExpired.status).toBe(409);
    expect(alreadyExpired.body.error.code).toBe('OFFER_EXPIRED');

    // Already ACCEPTED / non-pending
    mockClientQuery.mockResolvedValueOnce({
      rows: [
        {
          id: OFFER_ID,
          order_id: ORDER_ID,
          rider_id: RIDER_A_ID,
          status: 'ACCEPTED',
          expires_at: new Date(),
          is_expired: false,
        },
      ],
    });
    const notPending = await request(app)
      .post(`/api/riders/${RIDER_A_ID}/offers/${OFFER_ID}/accept`)
      .set('Authorization', `Bearer ${riderAToken}`);
    expect(notPending.status).toBe(409);
    expect(notPending.body.error.code).toBe('OFFER_NOT_PENDING');

    // Order already assigned to another rider
    mockClientQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: OFFER_ID,
            order_id: ORDER_ID,
            rider_id: RIDER_A_ID,
            status: 'PENDING',
            expires_at: new Date(),
            is_expired: false,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [makeOrderRow({ rider_id: RIDER_B_ID })] });
    const assigned = await request(app)
      .post(`/api/riders/${RIDER_A_ID}/offers/${OFFER_ID}/accept`)
      .set('Authorization', `Bearer ${riderAToken}`);
    expect(assigned.status).toBe(409);
    expect(assigned.body.error.code).toBe('ORDER_ALREADY_ASSIGNED');

    // Rider at capacity
    mockClientQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: OFFER_ID,
            order_id: ORDER_ID,
            rider_id: RIDER_A_ID,
            status: 'PENDING',
            expires_at: new Date(),
            is_expired: false,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [makeOrderRow()] })
      .mockResolvedValueOnce({ rows: [{ id: RIDER_A_ID, capacity: 2, active_orders: 2 }] });
    const atCap = await request(app)
      .post(`/api/riders/${RIDER_A_ID}/offers/${OFFER_ID}/accept`)
      .set('Authorization', `Bearer ${riderAToken}`);
    expect(atCap.status).toBe(409);
    expect(atCap.body.error.code).toBe('RIDER_AT_CAPACITY');
  });

  it('preserves cascadeKey across retries so expired cascades still retry up to attempt 12', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // expire stale
      .mockResolvedValueOnce({
        rows: [{ id: ORDER_ID, status: 'READY', rider_id: null, pickup_lat: 28.61, pickup_lng: 77.2 }],
      })
      .mockResolvedValueOnce({ rows: [] }) // no active pending offer
      .mockResolvedValueOnce({ rows: [] }); // tried riders

    const result = await processDispatchOrder(ORDER_ID, 1, OFFER_ID);
    expect(result).toMatchObject({ dispatched: false, reason: 'no_eligible_rider', retried: true });
    expect(mockEnqueueDispatchOrder).toHaveBeenCalledWith(ORDER_ID, 2, 5_000, OFFER_ID);
  });

  it('documents POST /api/riders/{id}/offers/{offerId}/accept in OpenAPI /docs.json', async () => {
    const app = createApp();
    const res = await request(app).get('/docs.json');

    expect(res.status).toBe(200);
    expect(res.body.paths['/api/riders/{id}/offers/{offerId}/accept']?.post).toBeDefined();
  });
});
