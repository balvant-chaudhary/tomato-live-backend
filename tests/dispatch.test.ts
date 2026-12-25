import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockQuery,
  mockFindNearestOnlineRiders,
  mockQueueAdd,
  mockQueueGetJob,
  mockQueueClose,
  mockEnv,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockFindNearestOnlineRiders: vi.fn(),
  mockQueueAdd: vi.fn(),
  mockQueueGetJob: vi.fn(),
  mockQueueClose: vi.fn(),
  mockEnv: {
    NODE_ENV: 'test' as const,
    PORT: 4000,
    DATABASE_URL: '',
    REDIS_URL: 'redis://localhost:6379',
    JWT_SECRET: 'test_jwt_secret',
    WEBHOOK_SECRET: 'test_webhook_secret',
    ENABLE_EVAL_HOOKS: true,
    GEMINI_API_KEY: '',
  },
}));

vi.mock('../src/config/env.js', () => ({
  env: mockEnv,
  loadEnv: () => mockEnv,
}));

vi.mock('../src/db/pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/pool.js')>();
  return {
    ...actual,
    query: (...args: unknown[]) => mockQuery(...args),
  };
});

vi.mock('../src/modules/riders/riders.geo.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/modules/riders/riders.geo.js')>();
  return {
    ...actual,
    findNearestOnlineRiders: (...args: unknown[]) => mockFindNearestOnlineRiders(...args),
  };
});

vi.mock('../src/modules/dispatch/dispatch.surge.js', () => ({
  calculateZoneSurge: vi.fn(async () => ({
    surge_multiplier: 1.0,
    level: 'NORMAL',
    ready_orders: 0,
    available_riders: 5,
    radius_km: 10,
  })),
}));

vi.mock('bullmq', () => {
  class MockQueue {
    on = vi.fn();
    add = mockQueueAdd;
    getJob = mockQueueGetJob;
    close = mockQueueClose;
    constructor(_name: string, _opts: unknown) {}
  }
  class MockWorker {
    on = vi.fn();
    close = vi.fn(async () => undefined);
    constructor(_name: string, _processor: unknown, _opts: unknown) {}
  }
  return {
    Queue: MockQueue,
    Worker: MockWorker,
  };
});

import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/middleware/auth.js';
import { onOrderReady } from '../src/modules/dispatch/dispatch.hooks.js';
import {
  buildBullMqConnectionOptions,
  closeDispatchQueueAndWorker,
  DISPATCH_ORDER_JOB,
  dispatchOrderJobId,
  EXPIRE_OFFER_JOB,
  expireOfferJobId,
} from '../src/modules/dispatch/dispatch.queue.js';
import {
  processDispatchOrder,
  processExpireOffer,
} from '../src/modules/dispatch/dispatch.service.js';

const ORDER_ID = '55555555-5555-4555-8555-555555555555';
const OFFER_ID = '66666666-6666-4666-8666-666666666666';
const RIDER_USER_ID = '33333333-3333-4333-8333-111111111111';
const RIDER_A_ID = '33333333-3333-4333-8333-222222222222';
const RIDER_B_ID = '33333333-3333-4333-8333-333333333333';
const RIDER_C_ID = '33333333-3333-4333-8333-444444444444';
const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';

const riderAToken = signAccessToken({ sub: RIDER_USER_ID, role: 'rider', actorId: RIDER_A_ID });
const customerToken = signAccessToken({ sub: CUSTOMER_ID, role: 'customer', actorId: CUSTOMER_ID });
const adminToken = signAccessToken({ sub: ADMIN_ID, role: 'admin', actorId: ADMIN_ID });

describe('M4 Part 1 BullMQ Dispatch Queue, Offers, and Test Hook', () => {
  beforeEach(async () => {
    await closeDispatchQueueAndWorker();
    mockEnv.REDIS_URL = 'redis://localhost:6379';
    mockQuery.mockReset();
    mockFindNearestOnlineRiders.mockReset();
    mockQueueAdd.mockReset();
    mockQueueGetJob.mockReset();
    mockQueueClose.mockReset();
    mockQueueAdd.mockResolvedValue({});
    mockQueueClose.mockResolvedValue(undefined);
  });

  describe('BullMQ connection options & job IDs', () => {
    it('parses rediss URLs with TLS, auth, db, and BullMQ-safe flags', () => {
      const opts = buildBullMqConnectionOptions(
        'rediss://default:s3cr%40t@redis.example.com:6380/2',
      );
      expect(opts).toEqual({
        host: 'redis.example.com',
        port: 6380,
        username: 'default',
        password: 's3cr@t',
        db: 2,
        tls: {},
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
      });

      const local = buildBullMqConnectionOptions('redis://127.0.0.1:6379');
      expect(local).toEqual({
        host: '127.0.0.1',
        port: 6379,
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
      });
    });

    it('formats dash-separated non-integer jobIds without colons', () => {
      const dId = dispatchOrderJobId(ORDER_ID, 1);
      const cId = dispatchOrderJobId(ORDER_ID, 1, OFFER_ID);
      const eId = expireOfferJobId(OFFER_ID);

      expect(dId).toBe(`dispatch-${ORDER_ID}-init-attempt-1`);
      expect(cId).toBe(`dispatch-${ORDER_ID}-${OFFER_ID}-attempt-1`);
      expect(eId).toBe(`expire-offer-${OFFER_ID}`);
      expect(dId).not.toContain(':');
      expect(cId).not.toContain(':');
      expect(eId).not.toContain(':');
      expect(/^\d+$/.test(dId)).toBe(false);
      expect(/^\d+$/.test(eId)).toBe(false);
    });
  });

  describe('onOrderReady hook', () => {
    it('enqueues dispatch-order asynchronously when REDIS_URL is configured and no-ops when blank', async () => {
      await onOrderReady(ORDER_ID);
      expect(mockQueueAdd).toHaveBeenCalledTimes(1);
      expect(mockQueueAdd).toHaveBeenCalledWith(
        DISPATCH_ORDER_JOB,
        { orderId: ORDER_ID, attempt: 1, cascadeKey: 'init' },
        { jobId: `dispatch-${ORDER_ID}-init-attempt-1` },
      );

      mockQueueAdd.mockReset();
      mockEnv.REDIS_URL = '';
      await onOrderReady(ORDER_ID);
      expect(mockQueueAdd).not.toHaveBeenCalled();
    });
  });

  describe('processDispatchOrder', () => {
    it('skips missing, non-READY, already-assigned orders, and orders with active pending offers', async () => {
      // Non-READY
      mockQuery
        .mockResolvedValueOnce({ rows: [] }) // expire stale
        .mockResolvedValueOnce({
          rows: [{ id: ORDER_ID, status: 'ACCEPTED', rider_id: null, pickup_lat: 28.61, pickup_lng: 77.2 }],
        });
      const notReady = await processDispatchOrder(ORDER_ID, 1);
      expect(notReady).toEqual({ dispatched: false, reason: 'order_not_ready' });
      expect(mockFindNearestOnlineRiders).not.toHaveBeenCalled();

      // Already assigned
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{ id: ORDER_ID, status: 'READY', rider_id: RIDER_A_ID, pickup_lat: 28.61, pickup_lng: 77.2 }],
        });
      const assigned = await processDispatchOrder(ORDER_ID, 1);
      expect(assigned).toEqual({ dispatched: false, reason: 'already_assigned' });

      // Active pending offer exists
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{ id: ORDER_ID, status: 'READY', rider_id: null, pickup_lat: 28.61, pickup_lng: 77.2 }],
        })
        .mockResolvedValueOnce({ rows: [{ id: OFFER_ID }] });
      const activeOffer = await processDispatchOrder(ORDER_ID, 1);
      expect(activeOffer).toEqual({ dispatched: false, reason: 'active_offer_exists' });
    });

    it('excludes tried riders, preserves nearest-distance order across capacity filtering, creates 30s offer, and schedules expiry', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] }) // expire stale
        .mockResolvedValueOnce({
          rows: [{ id: ORDER_ID, status: 'READY', rider_id: null, pickup_lat: 28.6139, pickup_lng: 77.209 }],
        })
        .mockResolvedValueOnce({ rows: [] }) // no active pending offer
        .mockResolvedValueOnce({ rows: [{ rider_id: RIDER_A_ID }] }) // already tried
        .mockResolvedValueOnce({
          rows: [
            { id: RIDER_C_ID, active_orders: 0, capacity: 2 },
            { id: RIDER_B_ID, active_orders: 0, capacity: 2 },
          ],
        }) // Postgres returns reverse order
        .mockResolvedValueOnce({
          rows: [{ id: OFFER_ID, expires_at: new Date('2026-12-23T17:00:30.000Z') }],
        });

      mockFindNearestOnlineRiders
        .mockResolvedValueOnce([]) // 5km empty -> expands to 10km
        .mockResolvedValueOnce([
          { riderId: RIDER_B_ID, distanceKm: 6.1, lat: 28.66, lng: 77.21 },
          { riderId: RIDER_C_ID, distanceKm: 8.4, lat: 28.68, lng: 77.22 },
        ]);

      const result = await processDispatchOrder(ORDER_ID, 1);

      expect(result).toMatchObject({
        dispatched: true,
        offerId: OFFER_ID,
        riderId: RIDER_B_ID,
      });
      expect(mockFindNearestOnlineRiders).toHaveBeenNthCalledWith(1, {
        lat: 28.6139,
        lng: 77.209,
        radiusKm: 5,
        limit: 50,
        excludeRiderIds: [RIDER_A_ID],
      });
      expect(mockFindNearestOnlineRiders).toHaveBeenNthCalledWith(2, {
        lat: 28.6139,
        lng: 77.209,
        radiusKm: 10,
        limit: 50,
        excludeRiderIds: [RIDER_A_ID],
      });

      const insertCall = mockQuery.mock.calls[5];
      expect(String(insertCall?.[0])).toContain("INTERVAL '30 seconds'");
      expect(insertCall?.[1]).toEqual([ORDER_ID, RIDER_B_ID]);

      expect(mockQueueAdd).toHaveBeenCalledWith(
        EXPIRE_OFFER_JOB,
        { offerId: OFFER_ID, orderId: ORDER_ID },
        { jobId: `expire-offer-${OFFER_ID}`, delay: 30_000 },
      );
    });

    it('handles Postgres 23505 unique conflict gracefully', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{ id: ORDER_ID, status: 'READY', rider_id: null, pickup_lat: 28.61, pickup_lng: 77.2 }],
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: RIDER_B_ID, active_orders: 0, capacity: 2 }] })
        .mockRejectedValueOnce({ code: '23505' });

      mockFindNearestOnlineRiders.mockResolvedValueOnce([
        { riderId: RIDER_B_ID, distanceKm: 1.2, lat: 28.62, lng: 77.21 },
      ]);

      const result = await processDispatchOrder(ORDER_ID, 1);
      expect(result).toEqual({ dispatched: false, reason: 'offer_conflict' });
      expect(mockQueueAdd).not.toHaveBeenCalled();
    });

    it('retries with 5s delay when no eligible riders are nearby and stops at attempt 12', async () => {
      mockFindNearestOnlineRiders.mockResolvedValue([]);

      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{ id: ORDER_ID, status: 'READY', rider_id: null, pickup_lat: 28.61, pickup_lng: 77.2 }],
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] });

      const retryRes = await processDispatchOrder(ORDER_ID, 1);
      expect(retryRes).toMatchObject({ dispatched: false, reason: 'no_eligible_rider', retried: true });
      expect(mockFindNearestOnlineRiders).toHaveBeenCalledTimes(4);
      expect(mockQueueAdd).toHaveBeenCalledWith(
        DISPATCH_ORDER_JOB,
        { orderId: ORDER_ID, attempt: 2, cascadeKey: 'init' },
        { jobId: `dispatch-${ORDER_ID}-init-attempt-2`, delay: 5_000 },
      );

      mockQueueAdd.mockReset();
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{ id: ORDER_ID, status: 'READY', rider_id: null, pickup_lat: 28.61, pickup_lng: 77.2 }],
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] });

      const exhaustedRes = await processDispatchOrder(ORDER_ID, 12);
      expect(exhaustedRes).toMatchObject({ dispatched: false, reason: 'no_eligible_rider', retried: false });
      expect(mockQueueAdd).not.toHaveBeenCalled();
    });
  });

  describe('processExpireOffer', () => {
    it('expires PENDING offer and cascades with attempt=1 and unique cascadeKey', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ order_id: ORDER_ID }] });

      const result = await processExpireOffer(OFFER_ID);
      expect(result).toEqual({ expired: true, orderId: ORDER_ID });
      expect(mockQueueAdd).toHaveBeenCalledTimes(1);
      expect(mockQueueAdd).toHaveBeenCalledWith(
        DISPATCH_ORDER_JOB,
        { orderId: ORDER_ID, attempt: 1, cascadeKey: OFFER_ID },
        { jobId: `dispatch-${ORDER_ID}-${OFFER_ID}-attempt-1` },
      );
    });

    it('does nothing if offer is already accepted or expired', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await processExpireOffer(OFFER_ID);
      expect(result).toEqual({ expired: false });
      expect(mockQueueAdd).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/riders/:id/offers', () => {
    it('enforces auth, role, ownership, UUID validation, and exact response shape', async () => {
      const app = createApp();

      const unauth = await request(app).get(`/api/riders/${RIDER_A_ID}/offers`);
      expect(unauth.status).toBe(401);

      const asCustomer = await request(app)
        .get(`/api/riders/${RIDER_A_ID}/offers`)
        .set('Authorization', `Bearer ${customerToken}`);
      expect(asCustomer.status).toBe(403);

      const otherRider = await request(app)
        .get(`/api/riders/${RIDER_B_ID}/offers`)
        .set('Authorization', `Bearer ${riderAToken}`);
      expect(otherRider.status).toBe(403);
      expect(otherRider.body.error.code).toBe('FORBIDDEN');

      const badId = await request(app)
        .get('/api/riders/not-a-uuid/offers')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(badId.status).toBe(400);

      const expiresAt = new Date('2026-12-23T17:00:30.000Z');
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: OFFER_ID, order_id: ORDER_ID, expires_at: expiresAt }],
      });

      const ok = await request(app)
        .get(`/api/riders/${RIDER_A_ID}/offers`)
        .set('Authorization', `Bearer ${riderAToken}`);

      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({
        offers: [
          {
            offer_id: OFFER_ID,
            order_id: ORDER_ID,
            expires_at: '2026-12-23T17:00:30.000Z',
          },
        ],
      });
      expect(Object.keys(ok.body.offers[0]).sort()).toEqual([
        'expires_at',
        'offer_id',
        'order_id',
      ]);

      mockQuery.mockResolvedValueOnce({ rows: [] });
      const adminOk = await request(app)
        .get(`/api/riders/${RIDER_B_ID}/offers`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminOk.status).toBe(200);
      expect(adminOk.body).toEqual({ offers: [] });
    });

    it('documents GET /api/riders/{id}/offers in OpenAPI /docs.json', async () => {
      const app = createApp();
      const res = await request(app).get('/docs.json');

      expect(res.status).toBe(200);
      expect(res.body.paths['/api/riders/{id}/offers']?.get).toBeDefined();
    });
  });
});
