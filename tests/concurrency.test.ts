import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

describe('G1 Concurrency Race Tests (unit simulation)', () => {
  it('serializes 5 parallel accepts on the same order so strictly 1 wins and 4 receive 409', async () => {
    vi.resetModules();

    const orderId = crypto.randomUUID();
    const offerIds = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    const riderIds = offerIds.map(() => crypto.randomUUID());

    // Async mutex simulating PostgreSQL row-level FOR UPDATE serialization.
    let lockChain: Promise<void> = Promise.resolve();
    const acquireLock = async () => {
      let release!: () => void;
      const prev = lockChain;
      lockChain = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      return release;
    };

    const dbOrder = {
      id: orderId,
      customer_id: crypto.randomUUID(),
      restaurant_id: crypto.randomUUID(),
      rider_id: null as string | null,
      status: 'READY',
      payment_status: 'PAID',
      total: '19.50',
      items: [],
      pickup_lat: 28.627,
      pickup_lng: 77.365,
      dropoff_lat: 28.64,
      dropoff_lng: 77.38,
      created_at: new Date(),
      updated_at: new Date(),
      ready_at: new Date(),
      accepted_at: new Date(),
      picked_up_at: null,
      delivered_at: null,
    };

    const dbOffers = new Map(
      offerIds.map((id, i) => [
        id,
        {
          id,
          order_id: orderId,
          rider_id: riderIds[i]!,
          status: 'PENDING',
          expires_at: new Date(Date.now() + 30_000),
          is_expired: false,
        },
      ]),
    );
    const dbRiders = new Map(riderIds.map((id) => [id, { id, capacity: 2, active_orders: 0 }]));

    vi.doMock('../src/db/pool.js', () => ({
      query: async () => ({ rows: [] }),
      withTransaction: async <T>(
        fn: (client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<T>,
      ): Promise<T> => {
        const release = await acquireLock();
        try {
          return await fn({
            query: async (sql: string, params: unknown[] = []) => {
              if (sql.includes('FROM rider_offers') && sql.includes('FOR UPDATE')) {
                const [id, rId] = params as [string, string];
                const offer = dbOffers.get(id);
                return { rows: offer && offer.rider_id === rId ? [{ ...offer }] : [] };
              }
              if (sql.includes("UPDATE rider_offers") && sql.includes("'EXPIRED'")) {
                const [id] = params as [string];
                const offer = dbOffers.get(id)!;
                offer.status = 'EXPIRED';
                offer.is_expired = true;
                return { rows: [] };
              }
              if (sql.includes("UPDATE rider_offers") && sql.includes("'ACCEPTED'")) {
                const [id] = params as [string];
                dbOffers.get(id)!.status = 'ACCEPTED';
                return { rows: [] };
              }
              if (sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
                return { rows: [{ ...dbOrder }] };
              }
              if (sql.includes('FROM riders') && sql.includes('FOR UPDATE')) {
                const [rId] = params as [string];
                return { rows: [{ ...dbRiders.get(rId)! }] };
              }
              if (sql.includes('UPDATE orders')) {
                const [, rId] = params as [string, string];
                dbOrder.rider_id = rId;
                return { rows: [{ ...dbOrder }] };
              }
              if (sql.includes('UPDATE riders')) {
                const [rId] = params as [string];
                const rider = dbRiders.get(rId)!;
                rider.active_orders += 1;
                return { rows: [{ active_orders: rider.active_orders, capacity: rider.capacity }] };
              }
              if (sql.includes('INSERT INTO order_events')) {
                return { rows: [] };
              }
              return { rows: [] };
            },
          });
        } finally {
          release();
        }
      },
    }));

    vi.doMock('../src/modules/dispatch/dispatch.queue.js', () => ({
      DEFAULT_OFFER_EXPIRY_DELAY_MS: 30_000,
      enqueueDispatchOrder: vi.fn(async () => undefined),
      enqueueExpireOffer: vi.fn(async () => undefined),
      cancelExpireOfferJob: vi.fn(async () => undefined),
      startDispatchWorker: vi.fn(),
      closeDispatchQueueAndWorker: vi.fn(async () => undefined),
    }));

    vi.doMock('../src/modules/dispatch/dispatch.surge.js', () => ({
      calculateZoneSurge: vi.fn(async () => ({
        surge_multiplier: 1.0,
        level: 'NORMAL',
        ready_orders: 0,
        available_riders: 5,
        radius_km: 10,
      })),
    }));

    vi.doMock('../src/modules/tracking/tracking.hooks.js', () => ({
      onOrderUpdated: vi.fn(async () => undefined),
      onRiderLocationUpdated: vi.fn(async () => undefined),
    }));

    vi.doMock('../src/modules/riders/riders.geo.js', () => ({
      findNearestOnlineRiders: vi.fn(async () => []),
      addRiderActiveOrder: vi.fn(async () => undefined),
    }));

    const { acceptRiderOffer } = await import('../src/modules/dispatch/dispatch.service.js');

    const results = await Promise.allSettled(
      offerIds.map((offerId, i) =>
        acceptRiderOffer(riderIds[i]!, offerId, {
          id: riderIds[i]!,
          role: 'rider',
          actorId: riderIds[i]!,
        }),
      ),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({
        statusCode: 409,
        code: 'ORDER_ALREADY_ASSIGNED',
      });
    }
    expect(dbOrder.rider_id).not.toBeNull();
    vi.doUnmock('../src/db/pool.js');
    vi.doUnmock('../src/modules/dispatch/dispatch.queue.js');
    vi.doUnmock('../src/modules/dispatch/dispatch.surge.js');
    vi.doUnmock('../src/modules/tracking/tracking.hooks.js');
    vi.doUnmock('../src/modules/riders/riders.geo.js');
  });

  it('caps a single rider (capacity=2) at strictly 2 wins across 3 concurrent order accepts', async () => {
    vi.resetModules();

    const riderId = crypto.randomUUID();
    const rider = { id: riderId, capacity: 2, active_orders: 0 };
    const orderIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const offerIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];

    let lockChain: Promise<void> = Promise.resolve();
    const acquireLock = async () => {
      let release!: () => void;
      const prev = lockChain;
      lockChain = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      return release;
    };

    const dbOrders = new Map(
      orderIds.map((id) => [
        id,
        {
          id,
          customer_id: crypto.randomUUID(),
          restaurant_id: crypto.randomUUID(),
          rider_id: null as string | null,
          status: 'READY',
          payment_status: 'PAID',
          total: '20.00',
          items: [],
          pickup_lat: 28.627,
          pickup_lng: 77.365,
          dropoff_lat: 28.64,
          dropoff_lng: 77.38,
          created_at: new Date(),
          updated_at: new Date(),
          ready_at: new Date(),
          accepted_at: new Date(),
          picked_up_at: null,
          delivered_at: null,
        },
      ]),
    );
    const dbOffers = new Map(
      offerIds.map((id, i) => [
        id,
        {
          id,
          order_id: orderIds[i]!,
          rider_id: riderId,
          status: 'PENDING',
          expires_at: new Date(Date.now() + 30_000),
          is_expired: false,
        },
      ]),
    );

    vi.doMock('../src/db/pool.js', () => ({
      query: async () => ({ rows: [] }),
      withTransaction: async <T>(
        fn: (client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<T>,
      ): Promise<T> => {
        const release = await acquireLock();
        try {
          return await fn({
            query: async (sql: string, params: unknown[] = []) => {
              if (sql.includes('FROM rider_offers') && sql.includes('FOR UPDATE')) {
                const [id] = params as [string];
                return { rows: [{ ...dbOffers.get(id)! }] };
              }
              if (sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
                const [oId] = params as [string];
                return { rows: [{ ...dbOrders.get(oId)! }] };
              }
              if (sql.includes('FROM riders') && sql.includes('FOR UPDATE')) {
                return { rows: [{ ...rider }] };
              }
              if (sql.includes("UPDATE rider_offers") && sql.includes("'ACCEPTED'")) {
                const [id] = params as [string];
                dbOffers.get(id)!.status = 'ACCEPTED';
                return { rows: [] };
              }
              if (sql.includes('UPDATE orders')) {
                const [oId, rId] = params as [string, string];
                const order = dbOrders.get(oId)!;
                order.rider_id = rId;
                return { rows: [{ ...order }] };
              }
              if (sql.includes('UPDATE riders')) {
                rider.active_orders += 1;
                return { rows: [{ active_orders: rider.active_orders, capacity: rider.capacity }] };
              }
              return { rows: [] };
            },
          });
        } finally {
          release();
        }
      },
    }));

    vi.doMock('../src/modules/dispatch/dispatch.queue.js', () => ({
      DEFAULT_OFFER_EXPIRY_DELAY_MS: 30_000,
      enqueueDispatchOrder: vi.fn(async () => undefined),
      enqueueExpireOffer: vi.fn(async () => undefined),
      cancelExpireOfferJob: vi.fn(async () => undefined),
      startDispatchWorker: vi.fn(),
      closeDispatchQueueAndWorker: vi.fn(async () => undefined),
    }));

    vi.doMock('../src/modules/dispatch/dispatch.surge.js', () => ({
      calculateZoneSurge: vi.fn(async () => ({
        surge_multiplier: 1.0,
        level: 'NORMAL',
        ready_orders: 0,
        available_riders: 1,
        radius_km: 10,
      })),
    }));

    vi.doMock('../src/modules/tracking/tracking.hooks.js', () => ({
      onOrderUpdated: vi.fn(async () => undefined),
      onRiderLocationUpdated: vi.fn(async () => undefined),
    }));

    vi.doMock('../src/modules/riders/riders.geo.js', () => ({
      findNearestOnlineRiders: vi.fn(async () => []),
      addRiderActiveOrder: vi.fn(async () => undefined),
    }));

    const { acceptRiderOffer } = await import('../src/modules/dispatch/dispatch.service.js');

    const results = await Promise.allSettled(
      offerIds.map((offerId) =>
        acceptRiderOffer(riderId, offerId, {
          id: riderId,
          role: 'rider',
          actorId: riderId,
        }),
      ),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      statusCode: 409,
      code: 'RIDER_AT_CAPACITY',
    });
    expect(rider.active_orders).toBe(2);

    vi.doUnmock('../src/db/pool.js');
    vi.doUnmock('../src/modules/dispatch/dispatch.queue.js');
    vi.doUnmock('../src/modules/dispatch/dispatch.surge.js');
    vi.doUnmock('../src/modules/tracking/tracking.hooks.js');
    vi.doUnmock('../src/modules/riders/riders.geo.js');
  });
});
