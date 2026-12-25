import crypto from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closePool, query } from '../src/db/pool.js';
import { acceptRiderOffer } from '../src/modules/dispatch/dispatch.service.js';
import { closeRedisClients } from '../src/redis/client.js';

const runIntegration = process.env.RUN_INTEGRATION_TESTS === 'true';

describe.skipIf(!runIntegration)('G1 Concurrency Race Integration Tests (real Postgres + Redis)', () => {
  const createdUserIds: string[] = [];

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await query(
        `DELETE FROM orders WHERE customer_id = ANY($1::uuid[])`,
        [createdUserIds],
      );
      await query(
        `DELETE FROM users WHERE id = ANY($1::uuid[])`,
        [createdUserIds],
      );
    }

    await Promise.allSettled([closePool(), closeRedisClients()]);
  });

  async function seedFixture(riderCount: number, orderCount: number, riderCapacity = 2) {
    const tag = crypto.randomBytes(6).toString('hex');

    const customerUserId = crypto.randomUUID();
    const restUserId = crypto.randomUUID();
    const restaurantId = crypto.randomUUID();
    createdUserIds.push(customerUserId, restUserId);

    await query(
      `INSERT INTO users (id, email, password_hash, role, name)
       VALUES ($1, $2, 'hash', 'customer', 'Int Cust'),
              ($3, $4, 'hash', 'restaurant', 'Int Rest')`,
      [customerUserId, `int.c.${tag}@tomato.local`, restUserId, `int.r.${tag}@tomato.local`],
    );
    await query(
      `INSERT INTO restaurants (id, user_id, name, lat, lng)
       VALUES ($1, $2, 'Int Rest', 28.627, 77.365)`,
      [restaurantId, restUserId],
    );

    const riders: Array<{ userId: string; id: string }> = [];
    for (let i = 0; i < riderCount; i += 1) {
      const uId = crypto.randomUUID();
      const rId = crypto.randomUUID();
      createdUserIds.push(uId);
      await query(
        `INSERT INTO users (id, email, password_hash, role, name)
         VALUES ($1, $2, 'hash', 'rider', $3)`,
        [uId, `int.d.${tag}.${i}@tomato.local`, `Int Rider ${i}`],
      );
      await query(
        `INSERT INTO riders (id, user_id, capacity, active_orders, last_lat, last_lng, last_seen_at)
         VALUES ($1, $2, $3, 0, 28.627, 77.365, NOW())`,
        [rId, uId, riderCapacity],
      );
      riders.push({ userId: uId, id: rId });
    }

    const orderIds: string[] = [];
    for (let i = 0; i < orderCount; i += 1) {
      const oId = crypto.randomUUID();
      await query(
        `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total, items, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, ready_at, accepted_at)
         VALUES ($1, $2, $3, 'READY', 'PAID', 25.00, '[]'::jsonb, 28.627, 77.365, 28.64, 77.38, NOW(), NOW())`,
        [oId, customerUserId, restaurantId],
      );
      orderIds.push(oId);
    }

    return { riders, orderIds };
  }

  it('prevents double assignment under concurrent accepts on the same order', async () => {
    const { riders, orderIds } = await seedFixture(1, 1, 2);
    const rider = riders[0]!;
    const orderId = orderIds[0]!;
    const offerId = crypto.randomUUID();

    await query(
      `INSERT INTO rider_offers (id, order_id, rider_id, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', NOW() + INTERVAL '30 seconds')`,
      [offerId, orderId, rider.id],
    );

    const results = await Promise.allSettled([
      acceptRiderOffer(rider.id, offerId, { id: rider.userId, role: 'rider', actorId: rider.id }),
      acceptRiderOffer(rider.id, offerId, { id: rider.userId, role: 'rider', actorId: rider.id }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const riderRow = await query<{ active_orders: number }>(
      `SELECT active_orders FROM riders WHERE id = $1`,
      [rider.id],
    );
    expect(riderRow.rows[0]?.active_orders).toBe(1);
  });

  it('enforces rider capacity=2 under 3 concurrent accepts across 3 orders', async () => {
    const { riders, orderIds } = await seedFixture(1, 3, 2);
    const rider = riders[0]!;
    const offerIds: string[] = [];

    for (const orderId of orderIds) {
      const offerId = crypto.randomUUID();
      offerIds.push(offerId);
      await query(
        `INSERT INTO rider_offers (id, order_id, rider_id, status, expires_at)
         VALUES ($1, $2, $3, 'PENDING', NOW() + INTERVAL '30 seconds')`,
        [offerId, orderId, rider.id],
      );
    }

    const results = await Promise.allSettled(
      offerIds.map((offerId) =>
        acceptRiderOffer(rider.id, offerId, { id: rider.userId, role: 'rider', actorId: rider.id }),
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

    const riderRow = await query<{ active_orders: number }>(
      `SELECT active_orders FROM riders WHERE id = $1`,
      [rider.id],
    );
    expect(riderRow.rows[0]?.active_orders).toBe(2);
  });

  it('rejects expired offers with 409 OFFER_EXPIRED and commits EXPIRED status', async () => {
    const { riders, orderIds } = await seedFixture(1, 1, 2);
    const rider = riders[0]!;
    const orderId = orderIds[0]!;
    const offerId = crypto.randomUUID();

    await query(
      `INSERT INTO rider_offers (id, order_id, rider_id, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', NOW() - INTERVAL '5 seconds')`,
      [offerId, orderId, rider.id],
    );

    await expect(
      acceptRiderOffer(rider.id, offerId, { id: rider.userId, role: 'rider', actorId: rider.id }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'OFFER_EXPIRED' });

    const offerRow = await query<{ status: string }>(
      `SELECT status FROM rider_offers WHERE id = $1`,
      [offerId],
    );
    expect(offerRow.rows[0]?.status).toBe('EXPIRED');
  });
});
