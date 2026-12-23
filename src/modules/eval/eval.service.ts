import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { env } from '../../config/env.js';
import { withTransaction } from '../../db/pool.js';
import { signAccessToken } from '../../middleware/auth.js';
import {
  assertPipelineSucceeded,
  getConnectedRedisClient,
  RIDERS_GEO_KEY,
  RIDER_EXISTS_TTL_SECONDS,
  RIDER_LOCATION_TTL_SECONDS,
  RIDER_ONLINE_TTL_SECONDS,
  riderExistsKey,
  riderLocationKey,
  riderOnlineKey,
} from '../riders/riders.geo.js';
import type { EvalActorsInput } from './eval.schemas.js';

const EARTH_KM_PER_DEGREE_LAT = 111.32;

export interface EvalRiderResult {
  id: string;
  token: string;
  capacity: number;
}

export interface EvalActorResult {
  id: string;
  token: string;
}

export interface EvalActorsResponse {
  riders: EvalRiderResult[];
  restaurants: EvalActorResult[];
  customers: EvalActorResult[];
}

interface PendingRider {
  userId: string;
  id: string;
  email: string;
  name: string;
  capacity: number;
  lat: number;
  lng: number;
}

interface PendingRestaurant {
  userId: string;
  id: string;
  email: string;
  name: string;
  lat: number;
  lng: number;
}

interface PendingCustomer {
  userId: string;
  id: string;
  email: string;
  name: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function jitterCoordinate(
  centerLat: number,
  centerLng: number,
  minKm: number,
  maxKm: number,
): { lat: number; lng: number } {
  const distanceKm = minKm + Math.random() * (maxKm - minKm);
  const bearing = Math.random() * 2 * Math.PI;
  const dLat = (distanceKm * Math.cos(bearing)) / EARTH_KM_PER_DEGREE_LAT;
  const cosLat = Math.max(Math.abs(Math.cos((centerLat * Math.PI) / 180)), 0.01);
  const dLng = (distanceKm * Math.sin(bearing)) / (EARTH_KM_PER_DEGREE_LAT * cosLat);

  return {
    lat: Number(clamp(centerLat + dLat, -90, 90).toFixed(6)),
    lng: Number(clamp(centerLng + dLng, -180, 180).toFixed(6)),
  };
}

async function seedRidersInRedis(riders: readonly PendingRider[]): Promise<void> {
  if (!env.REDIS_URL || riders.length === 0) {
    return;
  }

  const client = await getConnectedRedisClient();
  const ts = String(Date.now());

  const pipeline = client.pipeline();
  for (const rider of riders) {
    pipeline.geoadd(RIDERS_GEO_KEY, rider.lng, rider.lat, rider.id);
    pipeline.set(riderOnlineKey(rider.id), '1', 'EX', RIDER_ONLINE_TTL_SECONDS);
    pipeline.set(riderExistsKey(rider.id), '1', 'EX', RIDER_EXISTS_TTL_SECONDS);
    pipeline.hset(riderLocationKey(rider.id), {
      lat: String(rider.lat),
      lng: String(rider.lng),
      ts,
    });
    pipeline.expire(riderLocationKey(rider.id), RIDER_LOCATION_TTL_SECONDS);
  }

  const results = await pipeline.exec();
  assertPipelineSucceeded(results);
}

export async function createEvalActors(input: EvalActorsInput): Promise<EvalActorsResponse> {
  const batchId = crypto.randomBytes(6).toString('hex');
  const capacity = input.rider_capacity;

  const riders: PendingRider[] = Array.from({ length: input.riders }, (_, index) => {
    const coords = jitterCoordinate(input.near.lat, input.near.lng, 0.5, 3.0);
    return {
      userId: crypto.randomUUID(),
      id: crypto.randomUUID(),
      email: `eval.rider.${batchId}.${index}@tomato.local`,
      name: `Eval Rider ${index + 1}`,
      capacity,
      lat: coords.lat,
      lng: coords.lng,
    };
  });

  const restaurants: PendingRestaurant[] = Array.from({ length: input.restaurants }, (_, index) => {
    const coords = jitterCoordinate(input.near.lat, input.near.lng, 0.1, 2.0);
    return {
      userId: crypto.randomUUID(),
      id: crypto.randomUUID(),
      email: `eval.restaurant.${batchId}.${index}@tomato.local`,
      name: `Eval Restaurant ${index + 1}`,
      lat: coords.lat,
      lng: coords.lng,
    };
  });

  const customers: PendingCustomer[] = Array.from({ length: input.customers }, (_, index) => {
    const userId = crypto.randomUUID();
    return {
      userId,
      id: userId,
      email: `eval.customer.${batchId}.${index}@tomato.local`,
      name: `Eval Customer ${index + 1}`,
    };
  });

  const totalUsers = riders.length + restaurants.length + customers.length;

  if (totalUsers > 0) {
    // Compute a single strong random bcrypt hash per batch so bulk seeding stays fast.
    const evalPasswordHash = await bcrypt.hash(crypto.randomBytes(18).toString('hex'), 10);

    const userIds: string[] = [];
    const userEmails: string[] = [];
    const userPasswordHashes: string[] = [];
    const userRoles: string[] = [];
    const userNames: string[] = [];

    for (const rider of riders) {
      userIds.push(rider.userId);
      userEmails.push(rider.email);
      userPasswordHashes.push(evalPasswordHash);
      userRoles.push('rider');
      userNames.push(rider.name);
    }

    for (const restaurant of restaurants) {
      userIds.push(restaurant.userId);
      userEmails.push(restaurant.email);
      userPasswordHashes.push(evalPasswordHash);
      userRoles.push('restaurant');
      userNames.push(restaurant.name);
    }

    for (const customer of customers) {
      userIds.push(customer.userId);
      userEmails.push(customer.email);
      userPasswordHashes.push(evalPasswordHash);
      userRoles.push('customer');
      userNames.push(customer.name);
    }

    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO users (id, email, password_hash, role, name)
         SELECT * FROM UNNEST($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[])`,
        [userIds, userEmails, userPasswordHashes, userRoles, userNames],
      );

      if (riders.length > 0) {
        await client.query(
          `INSERT INTO riders (id, user_id, capacity, active_orders, last_lat, last_lng, last_seen_at)
           SELECT id, user_id, capacity, 0, last_lat, last_lng, NOW()
           FROM UNNEST($1::uuid[], $2::uuid[], $3::int[], $4::double precision[], $5::double precision[])
             AS t(id, user_id, capacity, last_lat, last_lng)`,
          [
            riders.map((r) => r.id),
            riders.map((r) => r.userId),
            riders.map((r) => r.capacity),
            riders.map((r) => r.lat),
            riders.map((r) => r.lng),
          ],
        );
      }

      if (restaurants.length > 0) {
        await client.query(
          `INSERT INTO restaurants (id, user_id, name, lat, lng)
           SELECT * FROM UNNEST($1::uuid[], $2::uuid[], $3::text[], $4::double precision[], $5::double precision[])`,
          [
            restaurants.map((r) => r.id),
            restaurants.map((r) => r.userId),
            restaurants.map((r) => r.name),
            restaurants.map((r) => r.lat),
            restaurants.map((r) => r.lng),
          ],
        );
      }
    });
  }

  await seedRidersInRedis(riders);

  return {
    riders: riders.map((rider) => ({
      id: rider.id,
      token: signAccessToken({
        sub: rider.userId,
        role: 'rider',
        actorId: rider.id,
        email: rider.email,
      }),
      capacity: rider.capacity,
    })),
    restaurants: restaurants.map((restaurant) => ({
      id: restaurant.id,
      token: signAccessToken({
        sub: restaurant.userId,
        role: 'restaurant',
        actorId: restaurant.id,
        email: restaurant.email,
      }),
    })),
    customers: customers.map((customer) => ({
      id: customer.id,
      token: signAccessToken({
        sub: customer.userId,
        role: 'customer',
        actorId: customer.id,
        email: customer.email,
      }),
    })),
  };
}
