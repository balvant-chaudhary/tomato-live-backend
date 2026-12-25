import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockQuery,
  mockClientQuery,
  mockFindNearestOnlineRiders,
  mockQueueAdd,
  redisCounters,
  redisPttls,
  redisStrings,
  mockEnv,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockClientQuery: vi.fn(),
  mockFindNearestOnlineRiders: vi.fn(),
  mockQueueAdd: vi.fn(),
  redisCounters: new Map<string, number>(),
  redisPttls: new Map<string, number>(),
  redisStrings: new Map<string, string>(),
  mockEnv: {
    NODE_ENV: 'test' as const,
    PORT: 4000,
    DATABASE_URL: '',
    REDIS_URL: 'redis://localhost:6379',
    JWT_SECRET: 'test_jwt_secret',
    WEBHOOK_SECRET: 'test_webhook_secret',
    ENABLE_EVAL_HOOKS: true,
    DISABLE_RATE_LIMIT: false,
    GEMINI_API_KEY: '',
    GEMINI_MODEL: 'gemini-3.5-flash-lite',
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
    withTransaction: async <T>(
      fn: (client: { query: typeof mockClientQuery }) => Promise<T>,
    ): Promise<T> => fn({ query: mockClientQuery }),
  };
});

vi.mock('../src/redis/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/redis/client.js')>();
  return {
    ...actual,
    getRedisClient: () => ({
      status: 'ready',
      connect: vi.fn(async () => undefined),
      incr: vi.fn(async (key: string) => {
        const next = (redisCounters.get(key) ?? 0) + 1;
        redisCounters.set(key, next);
        return next;
      }),
      pexpire: vi.fn(async (key: string, ms: number) => {
        redisPttls.set(key, ms);
        return 1;
      }),
      pttl: vi.fn(async (key: string) => redisPttls.get(key) ?? -1),
      get: vi.fn(async (key: string) => redisStrings.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, mode?: string, ttl?: number) => {
        redisStrings.set(key, value);
        if (mode === 'EX' && typeof ttl === 'number') {
          redisPttls.set(key, ttl * 1000);
        }
        return 'OK';
      }),
    }),
  };
});

vi.mock('../src/modules/riders/riders.geo.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/modules/riders/riders.geo.js')>();
  return {
    ...actual,
    findNearestOnlineRiders: (...args: unknown[]) => mockFindNearestOnlineRiders(...args),
    addRiderActiveOrder: vi.fn(async () => undefined),
  };
});

vi.mock('../src/modules/dispatch/dispatch.queue.js', () => ({
  DEFAULT_OFFER_EXPIRY_DELAY_MS: 30_000,
  enqueueDispatchOrder: vi.fn(async (...args: unknown[]) => {
    await mockQueueAdd('dispatch-order', ...args);
  }),
  enqueueExpireOffer: vi.fn(async (...args: unknown[]) => {
    await mockQueueAdd('expire-offer', ...args);
  }),
  cancelExpireOfferJob: vi.fn(async () => undefined),
  startDispatchWorker: vi.fn(),
  closeDispatchQueueAndWorker: vi.fn(async () => undefined),
}));

vi.mock('../src/modules/tracking/tracking.hooks.js', () => ({
  onOrderUpdated: vi.fn(async () => undefined),
  onRiderLocationUpdated: vi.fn(async () => undefined),
}));

import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/middleware/auth.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { rateLimit, resetRateLimitMemoryStore } from '../src/middleware/rateLimit.js';
import { selectBestDispatchCandidate } from '../src/modules/dispatch/dispatch.batching.js';
import {
  acceptRiderOffer,
  processDispatchOrder,
} from '../src/modules/dispatch/dispatch.service.js';
import { computeSurgeMultiplier } from '../src/modules/dispatch/dispatch.surge.js';

const ORDER_ID = '55555555-5555-4555-8555-555555555555';
const PAIRED_ORDER_ID = '55555555-5555-4555-8555-666666666666';
const OFFER_ID = '66666666-6666-4666-8666-666666666666';
const RIDER_A = '33333333-3333-4333-8333-111111111111';
const RIDER_B = '33333333-3333-4333-8333-222222222222';
const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const RESTAURANT_ID = '22222222-2222-4222-8222-222222222222';

const customerToken = signAccessToken({ sub: CUSTOMER_ID, role: 'customer', actorId: CUSTOMER_ID });

describe('Bonus 1, 2, and 3', () => {
  beforeEach(() => {
    mockEnv.REDIS_URL = 'redis://localhost:6379';
    mockEnv.DISABLE_RATE_LIMIT = false;
    redisCounters.clear();
    redisPttls.clear();
    redisStrings.clear();
    resetRateLimitMemoryStore();
    mockQuery.mockReset();
    mockClientQuery.mockReset();
    mockFindNearestOnlineRiders.mockReset();
    mockQueueAdd.mockReset();
    mockFindNearestOnlineRiders.mockResolvedValue([]);
  });

  describe('Bonus 1 — Rate Limiting', () => {
    it('sets X-RateLimit headers and returns 429 RATE_LIMIT_EXCEEDED via Redis fixed window', async () => {
      const mini = express();
      mini.get('/limited', rateLimit({ keyPrefix: 'test:redis', windowMs: 60_000, max: 2 }), (_req, res) => {
        res.json({ ok: true });
      });
      mini.use(errorHandler);

      const first = await request(mini).get('/limited');
      expect(first.status).toBe(200);
      expect(first.headers['x-ratelimit-limit']).toBe('2');
      expect(first.headers['x-ratelimit-remaining']).toBe('1');
      expect(Number(first.headers['x-ratelimit-reset'])).toBeGreaterThan(0);

      const second = await request(mini).get('/limited');
      expect(second.status).toBe(200);
      expect(second.headers['x-ratelimit-remaining']).toBe('0');

      const third = await request(mini).get('/limited');
      expect(third.status).toBe(429);
      expect(third.headers['x-ratelimit-remaining']).toBe('0');
      expect(third.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    });

    it('falls back to in-memory Map when REDIS_URL is blank and honors DISABLE_RATE_LIMIT', async () => {
      mockEnv.REDIS_URL = '';
      const mini = express();
      mini.get('/limited', rateLimit({ keyPrefix: 'test:mem', windowMs: 60_000, max: 1 }), (_req, res) => {
        res.json({ ok: true });
      });
      mini.use(errorHandler);

      const first = await request(mini).get('/limited');
      expect(first.status).toBe(200);
      const blocked = await request(mini).get('/limited');
      expect(blocked.status).toBe(429);

      mockEnv.DISABLE_RATE_LIMIT = true;
      const bypassed = await request(mini).get('/limited');
      expect(bypassed.status).toBe(200);
    });
  });

  describe('Bonus 2 — Surge-Aware Assignment', () => {
    it('computes all four surge tiers accurately', () => {
      expect(computeSurgeMultiplier(0, 5)).toMatchObject({ surge_multiplier: 1.0, level: 'NORMAL' });
      expect(computeSurgeMultiplier(3, 4)).toMatchObject({ surge_multiplier: 1.0, level: 'NORMAL' });
      expect(computeSurgeMultiplier(4, 4)).toMatchObject({ surge_multiplier: 1.25, level: 'MODERATE' });
      expect(computeSurgeMultiplier(7, 4)).toMatchObject({ surge_multiplier: 1.25, level: 'MODERATE' });
      expect(computeSurgeMultiplier(8, 4)).toMatchObject({ surge_multiplier: 1.5, level: 'HIGH' });
      expect(computeSurgeMultiplier(12, 4)).toMatchObject({ surge_multiplier: 2.0, level: 'CRITICAL' });
      expect(computeSurgeMultiplier(3, 0)).toMatchObject({ surge_multiplier: 2.0, level: 'CRITICAL' });
    });

    it('serves GET /api/dispatch/surge and expands dispatch radius during HIGH/CRITICAL surge', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          { pickup_lat: 28.627, pickup_lng: 77.365 },
          { pickup_lat: 28.628, pickup_lng: 77.366 },
          { pickup_lat: 28.629, pickup_lng: 77.367 },
          { pickup_lat: 28.63, pickup_lng: 77.368 },
          // Far outside 10km -> excluded
          { pickup_lat: 29.5, pickup_lng: 78.5 },
        ],
      });
      mockFindNearestOnlineRiders.mockResolvedValueOnce([
        { riderId: RIDER_A, distanceKm: 1.1, lat: 28.628, lng: 77.366 },
        { riderId: RIDER_B, distanceKm: 2.0, lat: 28.63, lng: 77.37 },
      ]);
      mockQuery.mockResolvedValueOnce({ rows: [{ id: RIDER_A }, { id: RIDER_B }] });

      const app = createApp();
      const res = await request(app)
        .get('/api/dispatch/surge?lat=28.627&lng=77.365')
        .set('Authorization', `Bearer ${customerToken}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        surge_multiplier: 1.5,
        level: 'HIGH',
        ready_orders: 4,
        available_riders: 2,
        radius_km: 10,
      });

      // Second call within 3s hits Redis zone surge cache without querying Postgres.
      mockQuery.mockReset();
      const cachedRes = await request(app)
        .get('/api/dispatch/surge?lat=28.627&lng=77.365')
        .set('Authorization', `Bearer ${customerToken}`);
      expect(cachedRes.status).toBe(200);
      expect(cachedRes.body).toEqual(res.body);
      expect(mockQuery).not.toHaveBeenCalled();

      // Verify processDispatchOrder skips 5km and starts at 10km when surge >= 1.5
      redisStrings.clear();
      mockQuery.mockReset();
      mockFindNearestOnlineRiders.mockReset();
      mockQuery
        .mockResolvedValueOnce({ rows: [] }) // expire stale
        .mockResolvedValueOnce({
          rows: [
            {
              id: ORDER_ID,
              status: 'READY',
              rider_id: null,
              pickup_lat: 28.627,
              pickup_lng: 77.365,
              dropoff_lat: 28.64,
              dropoff_lng: 77.38,
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] }) // active offer
        .mockResolvedValueOnce({ rows: [] }) // tried riders
        .mockResolvedValueOnce({
          rows: [
            { pickup_lat: 28.627, pickup_lng: 77.365 },
            { pickup_lat: 28.628, pickup_lng: 77.366 },
            { pickup_lat: 28.629, pickup_lng: 77.367 },
          ],
        }) // calculateZoneSurge ready orders
        .mockResolvedValueOnce({ rows: [{ id: RIDER_A }] }) // surge eligible riders
        .mockResolvedValueOnce({
          rows: [
            {
              id: RIDER_A,
              active_orders: 0,
              capacity: 2,
              existing_order_id: null,
              existing_order_status: null,
              existing_pickup_lat: null,
              existing_pickup_lng: null,
              existing_dropoff_lat: null,
              existing_dropoff_lng: null,
            },
          ],
        }) // candidate batch rows
        .mockResolvedValueOnce({
          rows: [{ id: OFFER_ID, expires_at: new Date() }],
        }); // INSERT rider_offers

      mockFindNearestOnlineRiders
        .mockResolvedValueOnce([{ riderId: RIDER_A, distanceKm: 1.0, lat: 28.63, lng: 77.37 }]) // surge query
        .mockResolvedValueOnce([{ riderId: RIDER_A, distanceKm: 1.0, lat: 28.63, lng: 77.37 }]); // first dispatch radius (10km)

      const dispatchRes = await processDispatchOrder(ORDER_ID, 1);
      expect(dispatchRes.dispatched).toBe(true);
      expect(dispatchRes.surgeMultiplier).toBe(2.0);
      expect(mockFindNearestOnlineRiders).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ radiusKm: 10 }),
      );
    });
  });

  describe('Bonus 3 — 2-Order Route Batching', () => {
    const newPickup = { lat: 28.627, lng: 77.365 };
    const newDropoff = { lat: 28.65, lng: 77.38 };

    it('batches aligned READY orders, rejects misaligned/picked-up/full-capacity riders, and logs batch metadata on accept', async () => {
      // Aligned pickup (<1.5km) and aligned dropoff (<3.5km) -> batched beats slightly farther idle rider.
      const aligned = selectBestDispatchCandidate({
        candidates: [
          { riderId: RIDER_A, distanceKm: 0.4, lat: 28.628, lng: 77.366 },
          { riderId: RIDER_B, distanceKm: 1.2, lat: 28.635, lng: 77.375 },
        ],
        riderRows: [
          {
            id: RIDER_A,
            active_orders: 1,
            capacity: 2,
            existing_order_id: PAIRED_ORDER_ID,
            existing_order_status: 'READY',
            existing_pickup_lat: 28.629, // ~0.22km
            existing_pickup_lng: 77.366,
            existing_dropoff_lat: 28.655, // ~0.56km
            existing_dropoff_lng: 77.382,
          },
          {
            id: RIDER_B,
            active_orders: 0,
            capacity: 2,
          },
        ],
        newPickup,
        newDropoff,
        surgeMultiplier: 1.0,
      });
      expect(aligned).toMatchObject({
        riderId: RIDER_A,
        batched: true,
        pairedOrderId: PAIRED_ORDER_ID,
      });

      // Far pickup (>1.5km) -> ineligible for batching -> selects idle RIDER_B.
      const farPickup = selectBestDispatchCandidate({
        candidates: [{ riderId: RIDER_A, distanceKm: 0.2, lat: 28.628, lng: 77.366 }],
        riderRows: [
          {
            id: RIDER_A,
            active_orders: 1,
            capacity: 2,
            existing_order_id: PAIRED_ORDER_ID,
            existing_order_status: 'READY',
            existing_pickup_lat: 28.66, // >3.5km away
            existing_pickup_lng: 77.365,
            existing_dropoff_lat: 28.65,
            existing_dropoff_lng: 77.38,
          },
        ],
        newPickup,
        newDropoff,
        surgeMultiplier: 2.0,
      });
      expect(farPickup).toBeNull();

      // Existing order already PICKED_UP -> ineligible.
      const alreadyPickedUp = selectBestDispatchCandidate({
        candidates: [{ riderId: RIDER_A, distanceKm: 0.2, lat: 28.628, lng: 77.366 }],
        riderRows: [
          {
            id: RIDER_A,
            active_orders: 1,
            capacity: 2,
            existing_order_id: PAIRED_ORDER_ID,
            existing_order_status: 'PICKED_UP',
            existing_pickup_lat: 28.627,
            existing_pickup_lng: 77.365,
            existing_dropoff_lat: 28.65,
            existing_dropoff_lng: 77.38,
          },
        ],
        newPickup,
        newDropoff,
        surgeMultiplier: 2.0,
      });
      expect(alreadyPickedUp).toBeNull();

      // Full capacity rider -> never selected.
      const atCap = selectBestDispatchCandidate({
        candidates: [{ riderId: RIDER_A, distanceKm: 0.1, lat: 28.627, lng: 77.365 }],
        riderRows: [{ id: RIDER_A, active_orders: 2, capacity: 2 }],
        newPickup,
        newDropoff,
        surgeMultiplier: 2.0,
      });
      expect(atCap).toBeNull();

      // acceptRiderOffer logs batched: true and paired_order_id when rider already holds 1 READY order.
      mockQuery.mockResolvedValue({ rows: [] });
      mockClientQuery
        .mockResolvedValueOnce({
          rows: [
            {
              id: OFFER_ID,
              order_id: ORDER_ID,
              rider_id: RIDER_A,
              status: 'PENDING',
              expires_at: new Date('2026-12-24T04:00:00.000Z'),
              is_expired: false,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              id: ORDER_ID,
              customer_id: CUSTOMER_ID,
              restaurant_id: RESTAURANT_ID,
              rider_id: null,
              status: 'READY',
              payment_status: 'PAID',
              total: '30.00',
              items: [],
              pickup_lat: 28.627,
              pickup_lng: 77.365,
              dropoff_lat: 28.65,
              dropoff_lng: 77.38,
              created_at: new Date(),
              updated_at: new Date(),
              ready_at: new Date(),
              accepted_at: new Date(),
              picked_up_at: null,
              delivered_at: null,
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [{ id: RIDER_A, capacity: 2, active_orders: 1 }] })
        .mockResolvedValueOnce({ rows: [{ id: PAIRED_ORDER_ID }] }) // existing READY order check
        .mockResolvedValueOnce({ rows: [] }) // UPDATE rider_offers
        .mockResolvedValueOnce({
          rows: [
            {
              id: ORDER_ID,
              customer_id: CUSTOMER_ID,
              restaurant_id: RESTAURANT_ID,
              rider_id: RIDER_A,
              status: 'READY',
              payment_status: 'PAID',
              total: '30.00',
              items: [],
              pickup_lat: 28.627,
              pickup_lng: 77.365,
              dropoff_lat: 28.65,
              dropoff_lng: 77.38,
              created_at: new Date(),
              updated_at: new Date(),
              ready_at: new Date(),
              accepted_at: new Date(),
              picked_up_at: null,
              delivered_at: null,
            },
          ],
        }) // UPDATE orders
        .mockResolvedValueOnce({ rows: [{ active_orders: 2, capacity: 2 }] }) // UPDATE riders
        .mockResolvedValueOnce({ rows: [] }); // INSERT order_events

      const accepted = await acceptRiderOffer(RIDER_A, OFFER_ID, {
        id: RIDER_A,
        role: 'rider',
        actorId: RIDER_A,
      });
      expect(accepted.rider).toEqual({ id: RIDER_A, active_orders: 2, capacity: 2 });

      const eventCall = mockClientQuery.mock.calls.find((call) =>
        String(call[0]).includes('INSERT INTO order_events'),
      );
      expect(JSON.parse(String(eventCall?.[1]?.[3]))).toMatchObject({
        event: 'rider_assigned',
        batched: true,
        paired_order_id: PAIRED_ORDER_ID,
        surge_multiplier: expect.any(Number),
      });
    });
  });

  it('documents GET /api/dispatch/surge in OpenAPI /docs.json', async () => {
    const app = createApp();
    const res = await request(app).get('/docs.json');
    expect(res.status).toBe(200);
    expect(res.body.paths['/api/dispatch/surge']?.get).toBeDefined();
  });
});
