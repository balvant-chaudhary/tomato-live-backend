import type { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { query } from '../../db/pool.js';
import { getRedisClient } from '../../redis/client.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDER_ONLINE_TTL_SECONDS = 60;
export const RIDER_LOCATION_TTL_SECONDS = 300;
export const RIDER_DB_SYNC_TTL_SECONDS = 30;
export const RIDER_EXISTS_TTL_SECONDS = 300;
export const RIDER_ACTIVE_ORDERS_TTL_SECONDS = 14_400;

export function riderOnlineKey(riderId: string): string {
  return `rider:online:${riderId}`;
}

export function riderLocationKey(riderId: string): string {
  return `rider:loc:${riderId}`;
}

export function riderDbSyncKey(riderId: string): string {
  return `rider:db_sync:${riderId}`;
}

export function riderExistsKey(riderId: string): string {
  return `rider:exists:${riderId}`;
}

export function riderActiveOrdersKey(riderId: string): string {
  return `rider:active_orders:${riderId}`;
}

export interface RiderLocationInput {
  lat: number;
  lng: number;
  heading?: number;
  speed_kmh?: number;
}

export interface RiderLiveLocation {
  lat: number;
  lng: number;
  ts: number;
  heading?: number;
  speed_kmh?: number;
}

export interface FindNearestOnlineRidersParams {
  lat: number;
  lng: number;
  radiusKm: number;
  limit?: number;
  excludeRiderIds?: readonly string[];
}

export interface NearbyOnlineRider {
  riderId: string;
  distanceKm: number;
  lat: number;
  lng: number;
}

export async function getConnectedRedisClient(): Promise<Redis> {
  const client = getRedisClient();
  if (client.status === 'wait') {
    await client.connect();
  }
  return client;
}

export function assertPipelineSucceeded(results: Array<[Error | null, unknown]> | null): void {
  if (!results) {
    return;
  }
  for (const [err] of results) {
    if (err) {
      throw err;
    }
  }
}

export async function recordRiderLocation(
  riderId: string,
  coords: RiderLocationInput,
): Promise<number> {
  const client = await getConnectedRedisClient();
  const ts = Date.now();

  const locationFields: Record<string, string> = {
    lat: String(coords.lat),
    lng: String(coords.lng),
    ts: String(ts),
  };
  if (coords.heading !== undefined) {
    locationFields.heading = String(coords.heading);
  }
  if (coords.speed_kmh !== undefined) {
    locationFields.speed_kmh = String(coords.speed_kmh);
  }

  const pipeline = client.pipeline();
  pipeline.geoadd(RIDERS_GEO_KEY, coords.lng, coords.lat, riderId);
  pipeline.set(riderOnlineKey(riderId), '1', 'EX', RIDER_ONLINE_TTL_SECONDS);
  pipeline.hset(riderLocationKey(riderId), locationFields);
  pipeline.expire(riderLocationKey(riderId), RIDER_LOCATION_TTL_SECONDS);

  const results = await pipeline.exec();
  assertPipelineSucceeded(results);

  // Throttle Postgres checkpoints to once every 30s per rider.
  const dbSyncKey = riderDbSyncKey(riderId);
  const acquired = await client.set(dbSyncKey, '1', 'EX', RIDER_DB_SYNC_TTL_SECONDS, 'NX');
  if (acquired === 'OK') {
    try {
      await query(
        `UPDATE riders
         SET last_lat = $1, last_lng = $2, last_seen_at = NOW()
         WHERE id = $3`,
        [coords.lat, coords.lng, riderId],
      );
    } catch (err) {
      if (typeof client.del === 'function') {
        await client.del(dbSyncKey).catch(() => undefined);
      }
      throw err;
    }
  }

  return ts;
}

export async function findNearestOnlineRiders(
  params: FindNearestOnlineRidersParams,
): Promise<NearbyOnlineRider[]> {
  const client = await getConnectedRedisClient();
  const limit = params.limit ?? 50;
  const excludeSet = new Set(params.excludeRiderIds ?? []);

  const rawResults = (await client.geosearch(
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    params.lng,
    params.lat,
    'BYRADIUS',
    params.radiusKm,
    'km',
    'ASC',
    'COUNT',
    limit,
    'WITHDIST',
    'WITHCOORD',
  )) as unknown[];

  if (!Array.isArray(rawResults) || rawResults.length === 0) {
    return [];
  }

  const candidates: NearbyOnlineRider[] = [];
  for (const entry of rawResults) {
    if (!Array.isArray(entry) || entry.length < 3) {
      continue;
    }
    const riderId = String(entry[0]);
    const distanceKm = Number(entry[1]);
    const coord = entry[2];
    if (!Array.isArray(coord) || coord.length < 2) {
      continue;
    }
    const lng = Number(coord[0]);
    const lat = Number(coord[1]);
    if (!Number.isFinite(distanceKm) || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      continue;
    }
    candidates.push({ riderId, distanceKm, lat, lng });
  }

  if (candidates.length === 0) {
    return [];
  }

  const onlinePipeline = client.pipeline();
  for (const candidate of candidates) {
    onlinePipeline.exists(riderOnlineKey(candidate.riderId));
  }
  const onlineResults = await onlinePipeline.exec();
  assertPipelineSucceeded(onlineResults);

  const onlineRiders: NearbyOnlineRider[] = [];
  const offlineRiderIds: string[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    const existsResult = onlineResults?.[i]?.[1];
    const online = Number(existsResult) === 1;

    if (!online) {
      offlineRiderIds.push(candidate.riderId);
      continue;
    }

    if (!excludeSet.has(candidate.riderId)) {
      onlineRiders.push(candidate);
    }
  }

  if (offlineRiderIds.length > 0) {
    await client.zrem(RIDERS_GEO_KEY, ...offlineRiderIds);
  }

  onlineRiders.sort((a, b) => a.distanceKm - b.distanceKm);
  return onlineRiders;
}

export async function isRiderOnline(riderId: string): Promise<boolean> {
  const client = await getConnectedRedisClient();
  return (await client.exists(riderOnlineKey(riderId))) === 1;
}

export async function getRiderLiveLocation(riderId: string): Promise<RiderLiveLocation | null> {
  const client = await getConnectedRedisClient();
  const data = await client.hgetall(riderLocationKey(riderId));

  if (!data || data.lat === undefined || data.lng === undefined || data.ts === undefined) {
    return null;
  }

  const lat = Number(data.lat);
  const lng = Number(data.lng);
  const ts = Number(data.ts);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(ts)) {
    return null;
  }

  const location: RiderLiveLocation = { lat, lng, ts };

  if (data.heading !== undefined) {
    const heading = Number(data.heading);
    if (Number.isFinite(heading)) {
      location.heading = heading;
    }
  }

  if (data.speed_kmh !== undefined) {
    const speedKmh = Number(data.speed_kmh);
    if (Number.isFinite(speedKmh)) {
      location.speed_kmh = speedKmh;
    }
  }

  return location;
}

export async function addRiderActiveOrder(riderId: string, orderId: string): Promise<void> {
  if (!env.REDIS_URL) {
    return;
  }

  const client = await getConnectedRedisClient();
  const key = riderActiveOrdersKey(riderId);
  const pipeline = client.pipeline();
  pipeline.sadd(key, orderId);
  pipeline.expire(key, RIDER_ACTIVE_ORDERS_TTL_SECONDS);
  const results = await pipeline.exec();
  assertPipelineSucceeded(results);
}

export async function removeRiderActiveOrder(riderId: string, orderId: string): Promise<void> {
  if (!env.REDIS_URL) {
    return;
  }

  const client = await getConnectedRedisClient();
  await client.srem(riderActiveOrdersKey(riderId), orderId);
}

export async function getRiderActiveOrderIds(riderId: string): Promise<string[]> {
  if (!env.REDIS_URL) {
    return [];
  }

  const client = await getConnectedRedisClient();
  return client.smembers(riderActiveOrdersKey(riderId));
}
