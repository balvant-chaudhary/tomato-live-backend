import { env } from '../../config/env.js';
import { query } from '../../db/pool.js';
import {
  findNearestOnlineRiders,
  getConnectedRedisClient,
} from '../riders/riders.geo.js';
import { haversineDistanceKm } from '../tracking/eta.js';

export const DEFAULT_SURGE_RADIUS_KM = 10;
export const SURGE_CACHE_TTL_SECONDS = 3;

export function surgeZoneCacheKey(lat: number, lng: number, radiusKm: number): string {
  return `surge:zone:${Math.round(lat * 20)}:${Math.round(lng * 20)}:${radiusKm}`;
}

export type SurgeLevel = 'NORMAL' | 'MODERATE' | 'HIGH' | 'CRITICAL';

export interface ZoneSurgeResult {
  surge_multiplier: number;
  level: SurgeLevel;
  ready_orders: number;
  available_riders: number;
  radius_km: number;
}

interface ReadyOrderCoordsRow {
  pickup_lat: number | string;
  pickup_lng: number | string;
}

interface IdRow {
  id: string;
}

interface FallbackRiderCoordsRow {
  id: string;
  last_lat: number | string;
  last_lng: number | string;
}

export function computeSurgeMultiplier(
  readyOrders: number,
  availableRiders: number,
): { demand_ratio: number; surge_multiplier: number; level: SurgeLevel } {
  const demandRatio = readyOrders / Math.max(availableRiders, 1);

  if (demandRatio < 1.0) {
    return { demand_ratio: demandRatio, surge_multiplier: 1.0, level: 'NORMAL' };
  }
  if (demandRatio < 2.0) {
    return { demand_ratio: demandRatio, surge_multiplier: 1.25, level: 'MODERATE' };
  }
  if (demandRatio < 3.0) {
    return { demand_ratio: demandRatio, surge_multiplier: 1.5, level: 'HIGH' };
  }
  return { demand_ratio: demandRatio, surge_multiplier: 2.0, level: 'CRITICAL' };
}

export async function calculateZoneSurge(
  lat: number,
  lng: number,
  radiusKm = DEFAULT_SURGE_RADIUS_KM,
): Promise<ZoneSurgeResult> {
  const cacheKey = surgeZoneCacheKey(lat, lng, radiusKm);

  if (env.REDIS_URL) {
    try {
      const client = await getConnectedRedisClient();
      if (typeof client.get === 'function') {
        const cached = await client.get(cacheKey);
        if (cached) {
          return JSON.parse(cached) as ZoneSurgeResult;
        }
      }
    } catch (err) {
      console.warn(`[dispatch:surge] Failed to read surge cache ${cacheKey}:`, err);
    }
  }

  const origin = { lat, lng };

  const readyOrdersResult = await query<ReadyOrderCoordsRow>(
    `SELECT pickup_lat, pickup_lng
     FROM orders
     WHERE status = 'READY' AND rider_id IS NULL`,
  );

  let readyOrders = 0;
  for (const row of readyOrdersResult.rows) {
    const distance = haversineDistanceKm(origin, {
      lat: Number(row.pickup_lat),
      lng: Number(row.pickup_lng),
    });
    if (distance <= radiusKm) {
      readyOrders += 1;
    }
  }

  let availableRiders = 0;
  if (env.REDIS_URL) {
    const nearbyOnline = await findNearestOnlineRiders({
      lat,
      lng,
      radiusKm,
      limit: 500,
    });

    if (nearbyOnline.length > 0) {
      const candidateIds = nearbyOnline.map((rider) => rider.riderId);
      const eligibleResult = await query<IdRow>(
        `SELECT id
         FROM riders
         WHERE id = ANY($1::uuid[]) AND active_orders < capacity`,
        [candidateIds],
      );
      availableRiders = eligibleResult.rows.length;
    }
  } else {
    const ridersResult = await query<FallbackRiderCoordsRow>(
      `SELECT id, last_lat, last_lng
       FROM riders
       WHERE active_orders < capacity AND last_lat IS NOT NULL AND last_lng IS NOT NULL`,
    );
    for (const row of ridersResult.rows) {
      const distance = haversineDistanceKm(origin, {
        lat: Number(row.last_lat),
        lng: Number(row.last_lng),
      });
      if (distance <= radiusKm) {
        availableRiders += 1;
      }
    }
  }

  const { surge_multiplier, level } = computeSurgeMultiplier(readyOrders, availableRiders);

  const result: ZoneSurgeResult = {
    surge_multiplier,
    level,
    ready_orders: readyOrders,
    available_riders: availableRiders,
    radius_km: radiusKm,
  };

  if (env.REDIS_URL) {
    try {
      const client = await getConnectedRedisClient();
      if (typeof client.set === 'function') {
        await client.set(cacheKey, JSON.stringify(result), 'EX', SURGE_CACHE_TTL_SECONDS);
      }
    } catch (err) {
      console.warn(`[dispatch:surge] Failed to write surge cache ${cacheKey}:`, err);
    }
  }

  return result;
}
