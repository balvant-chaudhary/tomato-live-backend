import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockQuery,
  mockGetRiderLiveLocation,
  mockGetRiderActiveOrderIds,
  mockRemoveRiderActiveOrder,
  mockSubscribe,
  mockUnsubscribe,
  mockPublish,
  mockEnv,
  listenersByEvent,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockGetRiderLiveLocation: vi.fn(),
  mockGetRiderActiveOrderIds: vi.fn(),
  mockRemoveRiderActiveOrder: vi.fn(),
  mockSubscribe: vi.fn(),
  mockUnsubscribe: vi.fn(),
  mockPublish: vi.fn(),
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
  listenersByEvent: new Map<string, Set<(...args: unknown[]) => void>>(),
}));

const emitEvent = (event: string, ...args: unknown[]) => {
  const listeners = listenersByEvent.get(event);
  if (!listeners) return;
  for (const listener of listeners) {
    listener(...args);
  }
};

const fakeSubscriber = {
  status: 'ready',
  connect: vi.fn(async () => undefined),
  on: (event: string, listener: (...args: unknown[]) => void) => {
    let set = listenersByEvent.get(event);
    if (!set) {
      set = new Set();
      listenersByEvent.set(event, set);
    }
    set.add(listener);
  },
  off: (event: string, listener: (...args: unknown[]) => void) => {
    listenersByEvent.get(event)?.delete(listener);
  },
  subscribe: async (...channels: string[]) => {
    mockSubscribe(...channels);
    return channels.length;
  },
  unsubscribe: async (...channels: string[]) => {
    mockUnsubscribe(...channels);
    return channels.length;
  },
};

const fakePublisher = {
  status: 'ready',
  connect: vi.fn(async () => undefined),
  publish: async (channel: string, message: string) => {
    mockPublish(channel, message);
    emitEvent('message', channel, message);
    return 1;
  },
};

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

vi.mock('../src/redis/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/redis/client.js')>();
  return {
    ...actual,
    getRedisSubscriber: () => fakeSubscriber,
    getRedisPublisher: () => fakePublisher,
  };
});

vi.mock('../src/modules/riders/riders.geo.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/modules/riders/riders.geo.js')>();
  return {
    ...actual,
    getRiderLiveLocation: (...args: unknown[]) => mockGetRiderLiveLocation(...args),
    getRiderActiveOrderIds: (...args: unknown[]) => mockGetRiderActiveOrderIds(...args),
    removeRiderActiveOrder: (...args: unknown[]) => mockRemoveRiderActiveOrder(...args),
  };
});

import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/middleware/auth.js';
import { calculateOrderEta, haversineDistanceKm } from '../src/modules/tracking/eta.js';
import {
  onOrderUpdated,
  onRiderLocationUpdated,
} from '../src/modules/tracking/tracking.hooks.js';
import {
  orderTrackingChannel,
  publishOrderTrackingEvent,
  resetTrackingPubSub,
  subscribeOrderTracking,
  type TrackingEventPayload,
} from '../src/modules/tracking/tracking.pubsub.js';

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUSTOMER_ID = '11111111-1111-4111-8111-999999999999';
const RESTAURANT_ID = '22222222-2222-4222-8222-222222222222';
const RIDER_ID = '33333333-3333-4333-8333-222222222222';
const ORDER_ID = '55555555-5555-4555-8555-555555555555';

const customerToken = signAccessToken({ sub: CUSTOMER_ID, role: 'customer', actorId: CUSTOMER_ID });
const otherCustomerToken = signAccessToken({
  sub: OTHER_CUSTOMER_ID,
  role: 'customer',
  actorId: OTHER_CUSTOMER_ID,
});

function makeTrackableOrderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID,
    customer_id: CUSTOMER_ID,
    restaurant_id: RESTAURANT_ID,
    rider_id: RIDER_ID,
    status: 'PICKED_UP',
    payment_status: 'PAID',
    pickup_lat: 28.6139,
    pickup_lng: 77.209,
    dropoff_lat: 28.65,
    dropoff_lng: 77.209,
    rider_last_lat: 28.62,
    rider_last_lng: 77.209,
    rider_last_seen_at: new Date('2026-12-23T17:15:00.000Z'),
    ...overrides,
  };
}

function makeSamplePayload(overrides: Partial<TrackingEventPayload> = {}): TrackingEventPayload {
  return {
    event: 'status_changed',
    order_id: ORDER_ID,
    status: 'PICKED_UP',
    payment_status: 'PAID',
    rider_id: RIDER_ID,
    rider_location: { lat: 28.62, lng: 77.209, ts: 1734974100000 },
    pickup: { lat: 28.6139, lng: 77.209 },
    dropoff: { lat: 28.65, lng: 77.209 },
    eta: {
      distance_km: 3.34,
      eta_minutes: 9,
      estimated_arrival_iso: '2026-12-23T17:24:00.000Z',
    },
    timestamp: '2026-12-23T17:15:00.000Z',
    ...overrides,
  };
}

describe('M5 Real-Time SSE Order Tracking & Dynamic ETA', () => {
  beforeEach(async () => {
    await resetTrackingPubSub();
    listenersByEvent.clear();
    mockEnv.REDIS_URL = 'redis://localhost:6379';
    mockQuery.mockReset();
    mockGetRiderLiveLocation.mockReset();
    mockGetRiderActiveOrderIds.mockReset();
    mockRemoveRiderActiveOrder.mockReset();
    mockSubscribe.mockReset();
    mockUnsubscribe.mockReset();
    mockPublish.mockReset();
    mockGetRiderLiveLocation.mockResolvedValue(null);
    mockGetRiderActiveOrderIds.mockResolvedValue([]);
    mockRemoveRiderActiveOrder.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await resetTrackingPubSub();
  });

  describe('Haversine distance & ETA calculator', () => {
    it('computes accurate Haversine distances', () => {
      const origin = { lat: 28.6139, lng: 77.209 };
      expect(haversineDistanceKm(origin, origin)).toBe(0);

      const oneDegreeNorth = { lat: 29.6139, lng: 77.209 };
      expect(haversineDistanceKm(origin, oneDegreeNorth)).toBeCloseTo(111.19, 1);
    });

    it('calculates status-specific ETAs and strictly decreases as rider approaches dropoff', () => {
      const pickup = { lat: 28.6139, lng: 77.209 };
      const dropoff = { lat: 28.6639, lng: 77.209 }; // ~5.56 km north
      const nowMs = Date.UTC(2026, 11, 23, 17, 0, 0);

      const delivered = calculateOrderEta({ status: 'DELIVERED', pickup, dropoff, nowMs });
      expect(delivered).toEqual({
        distance_km: 0,
        eta_minutes: 0,
        estimated_arrival_iso: null,
      });

      const cancelled = calculateOrderEta({ status: 'CANCELLED', pickup, dropoff, nowMs });
      expect(cancelled).toEqual({
        distance_km: 0,
        eta_minutes: 0,
        estimated_arrival_iso: null,
      });

      const placed = calculateOrderEta({ status: 'PLACED', pickup, dropoff, nowMs });
      expect(placed.distance_km).toBeCloseTo(5.56, 1);
      // 5.56km / 24kmh = 13.9 min + 15 min buffer = 29 min
      expect(placed.eta_minutes).toBe(29);
      expect(placed.estimated_arrival_iso).toBe(new Date(nowMs + 29 * 60_000).toISOString());

      const readyUnassigned = calculateOrderEta({ status: 'READY', pickup, dropoff, nowMs });
      const readyAssigned = calculateOrderEta({
        status: 'READY',
        pickup,
        dropoff,
        riderLocation: { lat: 28.6039, lng: 77.209 }, // ~1.11km before pickup
        nowMs,
      });
      expect(readyAssigned.distance_km).toBeGreaterThan(readyUnassigned.distance_km);
      expect(readyUnassigned.eta_minutes).toBe(22); // ~13.9 + 8
      expect(readyAssigned.eta_minutes).toBe(20); // ~16.7 + 3

      const farPickedUp = calculateOrderEta({
        status: 'PICKED_UP',
        pickup,
        dropoff,
        riderLocation: { lat: 28.6139, lng: 77.209 },
        speedKmh: 24,
        nowMs,
      });
      const nearPickedUp = calculateOrderEta({
        status: 'PICKED_UP',
        pickup,
        dropoff,
        riderLocation: { lat: 28.6539, lng: 77.209 },
        speedKmh: 24,
        nowMs,
      });
      const atDropoff = calculateOrderEta({
        status: 'PICKED_UP',
        pickup,
        dropoff,
        riderLocation: dropoff,
        speedKmh: 200, // out of 8..60 range -> default 24
        nowMs,
      });

      expect(nearPickedUp.eta_minutes).toBeLessThan(farPickedUp.eta_minutes);
      expect(nearPickedUp.distance_km).toBeLessThan(farPickedUp.distance_km);
      expect(atDropoff.eta_minutes).toBe(1);
    });
  });

  describe('Redis Pub/Sub multiplexer', () => {
    it('subscribes once for multiple listeners on the same order and unsubscribes only when the last leaves', async () => {
      const receivedA: TrackingEventPayload[] = [];
      const receivedB: TrackingEventPayload[] = [];

      const [unsubA, unsubB] = await Promise.all([
        subscribeOrderTracking(ORDER_ID, (msg) => receivedA.push(msg)),
        subscribeOrderTracking(ORDER_ID, (msg) => receivedB.push(msg)),
      ]);

      expect(mockSubscribe).toHaveBeenCalledTimes(1);
      expect(mockSubscribe).toHaveBeenCalledWith(orderTrackingChannel(ORDER_ID));
      expect(listenersByEvent.get('message')?.size ?? 0).toBe(1);

      const sample = makeSamplePayload();
      await publishOrderTrackingEvent(ORDER_ID, sample);

      expect(mockPublish).toHaveBeenCalledTimes(1);
      expect(receivedA).toEqual([sample]);
      expect(receivedB).toEqual([sample]);

      await unsubA();
      expect(mockUnsubscribe).not.toHaveBeenCalled();

      await unsubB();
      expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
      expect(mockUnsubscribe).toHaveBeenCalledWith(orderTrackingChannel(ORDER_ID));
    });

    it('falls back to in-process delivery when REDIS_URL is blank', async () => {
      mockEnv.REDIS_URL = '';
      const received: TrackingEventPayload[] = [];
      const unsub = await subscribeOrderTracking(ORDER_ID, (msg) => received.push(msg));

      const sample = makeSamplePayload({ event: 'rider_assigned' });
      await publishOrderTrackingEvent(ORDER_ID, sample);

      expect(mockSubscribe).not.toHaveBeenCalled();
      expect(mockPublish).not.toHaveBeenCalled();
      expect(received).toEqual([sample]);

      await unsub();
    });
  });

  describe('Tracking hooks', () => {
    it('onRiderLocationUpdated skips PostgreSQL completely when rider:active_orders is empty in Redis', async () => {
      mockGetRiderActiveOrderIds.mockResolvedValueOnce([]);
      const received: TrackingEventPayload[] = [];
      const unsub = await subscribeOrderTracking(ORDER_ID, (msg) => received.push(msg));

      await onRiderLocationUpdated(RIDER_ID, {
        lat: 28.63,
        lng: 77.209,
        ts: Date.UTC(2026, 11, 23, 17, 10, 0),
      });

      expect(mockGetRiderActiveOrderIds).toHaveBeenCalledWith(RIDER_ID);
      expect(mockQuery).not.toHaveBeenCalled();
      expect(received).toHaveLength(0);

      await unsub();
    });

    it('onRiderLocationUpdated publishes live location and recalculated ETA only for active orders and prunes stale IDs', async () => {
      const staleOrderId = '55555555-5555-4555-8555-999999999999';
      mockGetRiderActiveOrderIds.mockResolvedValueOnce([ORDER_ID, staleOrderId]);
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: ORDER_ID,
            status: 'PICKED_UP',
            payment_status: 'PAID',
            rider_id: RIDER_ID,
            pickup_lat: 28.6139,
            pickup_lng: 77.209,
            dropoff_lat: 28.65,
            dropoff_lng: 77.209,
          },
        ],
      });

      const received: TrackingEventPayload[] = [];
      const unsub = await subscribeOrderTracking(ORDER_ID, (msg) => received.push(msg));

      await onRiderLocationUpdated(RIDER_ID, {
        lat: 28.63,
        lng: 77.209,
        heading: 180,
        speed_kmh: 30,
        ts: Date.UTC(2026, 11, 23, 17, 10, 0),
      });

      expect(String(mockQuery.mock.calls[0]?.[0])).toContain('id = ANY($1::uuid[])');
      expect(String(mockQuery.mock.calls[0]?.[0])).toContain("status IN ('READY', 'PICKED_UP')");
      expect(mockRemoveRiderActiveOrder).toHaveBeenCalledWith(RIDER_ID, staleOrderId);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        event: 'rider_location',
        order_id: ORDER_ID,
        status: 'PICKED_UP',
        rider_id: RIDER_ID,
        rider_location: {
          lat: 28.63,
          lng: 77.209,
          heading: 180,
          speed_kmh: 30,
          ts: Date.UTC(2026, 11, 23, 17, 10, 0),
        },
      });
      expect(received[0]!.eta.eta_minutes).toBeGreaterThanOrEqual(1);

      // No active orders (e.g. only DELIVERED orders exist) -> publishes nothing and prunes stale ID.
      mockGetRiderActiveOrderIds.mockResolvedValueOnce([staleOrderId]);
      mockQuery.mockResolvedValueOnce({ rows: [] });
      await onRiderLocationUpdated(RIDER_ID, {
        lat: 28.65,
        lng: 77.209,
        ts: Date.UTC(2026, 11, 23, 17, 20, 0),
      });
      expect(received).toHaveLength(1);

      await unsub();
    });

    it('onOrderUpdated publishes order state change with live rider location from Redis', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: ORDER_ID,
            status: 'READY',
            payment_status: 'PAID',
            rider_id: RIDER_ID,
            pickup_lat: 28.6139,
            pickup_lng: 77.209,
            dropoff_lat: 28.65,
            dropoff_lng: 77.209,
          },
        ],
      });
      mockGetRiderLiveLocation.mockResolvedValueOnce({
        lat: 28.61,
        lng: 77.209,
        ts: 1734974100000,
        speed_kmh: 25,
      });

      const received: TrackingEventPayload[] = [];
      const unsub = await subscribeOrderTracking(ORDER_ID, (msg) => received.push(msg));

      await onOrderUpdated(ORDER_ID, 'rider_assigned', { rider_id: RIDER_ID });

      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        event: 'rider_assigned',
        order_id: ORDER_ID,
        status: 'READY',
        rider_id: RIDER_ID,
        rider_location: {
          lat: 28.61,
          lng: 77.209,
          ts: 1734974100000,
          speed_kmh: 25,
        },
        metadata: { rider_id: RIDER_ID },
      });

      await unsub();
    });
  });

  describe('GET /api/orders/:id/track (SSE)', () => {
    it('enforces auth (401), ownership (403), and order existence (404)', async () => {
      const app = createApp();

      const unauth = await request(app).get(`/api/orders/${ORDER_ID}/track`);
      expect(unauth.status).toBe(401);
      expect(unauth.body.error.code).toBe('UNAUTHORIZED');

      mockQuery.mockResolvedValueOnce({ rows: [] });
      const missing = await request(app)
        .get(`/api/orders/${ORDER_ID}/track`)
        .query({ token: customerToken });
      expect(missing.status).toBe(404);
      expect(missing.body.error.code).toBe('ORDER_NOT_FOUND');

      mockQuery.mockResolvedValueOnce({ rows: [makeTrackableOrderRow()] });
      const forbidden = await request(app)
        .get(`/api/orders/${ORDER_ID}/track`)
        .set('Authorization', `Bearer ${otherCustomerToken}`);
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.code).toBe('FORBIDDEN');
    });

    it('streams unnamed SSE snapshot frame via ?token=, pushes live updates, and unsubscribes on close', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [makeTrackableOrderRow()] });
      mockGetRiderLiveLocation.mockResolvedValueOnce(null); // forces Postgres fallback coords

      const app = createApp();
      const server = app.listen(0);
      const { port } = server.address() as AddressInfo;

      try {
        const frames: string[] = [];
        let buffer = '';

        await new Promise<void>((resolve, reject) => {
          const req = http.get(
            `http://127.0.0.1:${port}/api/orders/${ORDER_ID}/track?token=${encodeURIComponent(customerToken)}`,
            (res) => {
              try {
                expect(res.statusCode).toBe(200);
                expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8');
                expect(res.headers['cache-control']).toBe('no-cache, no-transform');
                expect(res.headers['x-accel-buffering']).toBe('no');
              } catch (err) {
                req.destroy();
                reject(err);
                return;
              }

              res.setEncoding('utf8');
              res.on('data', (chunk: string) => {
                buffer += chunk;
                const parts = buffer.split('\n\n');
                buffer = parts.pop() ?? '';
                for (const part of parts) {
                  if (!part.trim() || part.startsWith(':')) continue;
                  frames.push(part);
                }

                if (frames.length === 1) {
                  void publishOrderTrackingEvent(
                    ORDER_ID,
                    makeSamplePayload({
                      event: 'rider_location',
                      rider_location: { lat: 28.645, lng: 77.209, ts: 1734974200000 },
                      eta: {
                        distance_km: 0.56,
                        eta_minutes: 2,
                        estimated_arrival_iso: '2026-12-23T17:19:00.000Z',
                      },
                    }),
                  );
                } else if (frames.length === 2) {
                  req.destroy();
                  resolve();
                }
              });

              res.on('error', reject);
            },
          );

          req.on('error', (err) => {
            if (frames.length < 2) {
              reject(err);
            }
          });
        });

        expect(frames).toHaveLength(2);
        // Ensure unnamed SSE frames (no custom `event:` header line).
        expect(frames[0]!.startsWith('data: ')).toBe(true);
        expect(frames[1]!.startsWith('data: ')).toBe(true);
        expect(frames[0]).not.toContain('\nevent:');

        const snapshot = JSON.parse(frames[0]!.slice('data: '.length)) as TrackingEventPayload;
        expect(snapshot).toMatchObject({
          event: 'snapshot',
          order_id: ORDER_ID,
          status: 'PICKED_UP',
          rider_id: RIDER_ID,
          rider_location: { lat: 28.62, lng: 77.209 },
        });
        expect(snapshot.eta.eta_minutes).toBeGreaterThanOrEqual(1);

        const update = JSON.parse(frames[1]!.slice('data: '.length)) as TrackingEventPayload;
        expect(update).toMatchObject({
          event: 'rider_location',
          order_id: ORDER_ID,
          rider_location: { lat: 28.645, lng: 77.209 },
          eta: { distance_km: 0.56, eta_minutes: 2 },
        });
        expect(update.eta.eta_minutes).toBeLessThan(snapshot.eta.eta_minutes);

        // Allow async close cleanup to run.
        await new Promise((r) => setTimeout(r, 30));
        expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
        expect(mockUnsubscribe).toHaveBeenCalledWith(orderTrackingChannel(ORDER_ID));
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('documents GET /api/orders/{id}/track in OpenAPI /docs.json', async () => {
      const app = createApp();
      const res = await request(app).get('/docs.json');

      expect(res.status).toBe(200);
      expect(res.body.paths['/api/orders/{id}/track']?.get).toBeDefined();
      expect(
        res.body.paths['/api/orders/{id}/track'].get.responses['200'].content['text/event-stream'],
      ).toBeDefined();
    });
  });
});
