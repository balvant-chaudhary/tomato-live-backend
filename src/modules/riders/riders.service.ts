import { query } from '../../db/pool.js';
import { AppError } from '../../middleware/errorHandler.js';
import { onRiderLocationUpdated } from '../tracking/tracking.hooks.js';
import {
  getConnectedRedisClient,
  recordRiderLocation,
  RIDER_EXISTS_TTL_SECONDS,
  RIDER_ONLINE_TTL_SECONDS,
  riderExistsKey,
  riderOnlineKey,
  type RiderLocationInput,
} from './riders.geo.js';

export interface RiderLocationResponse {
  rider_id: string;
  lat: number;
  lng: number;
  online_ttl_seconds: number;
  timestamp: string;
}

export interface RiderOfferItem {
  offer_id: string;
  order_id: string;
  expires_at: string;
}

export interface RiderOffersResponse {
  offers: RiderOfferItem[];
}

interface PendingRiderOfferRow {
  id: string;
  order_id: string;
  expires_at: Date | string;
}

async function ensureRiderExists(riderId: string): Promise<void> {
  const client = await getConnectedRedisClient();
  const cached = await client.exists(riderOnlineKey(riderId), riderExistsKey(riderId));
  if (cached >= 1) {
    return;
  }

  const result = await query<{ id: string }>(
    `SELECT id FROM riders WHERE id = $1`,
    [riderId],
  );

  if (result.rows.length === 0) {
    throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
  }

  await client.set(riderExistsKey(riderId), '1', 'EX', RIDER_EXISTS_TTL_SECONDS);
}

export async function updateRiderLocation(
  riderId: string,
  coords: RiderLocationInput,
): Promise<RiderLocationResponse> {
  await ensureRiderExists(riderId);
  const ts = await recordRiderLocation(riderId, coords);

  try {
    await onRiderLocationUpdated(riderId, { ...coords, ts });
  } catch (err) {
    console.error(`[riders] onRiderLocationUpdated hook failed for rider ${riderId}:`, err);
  }

  return {
    rider_id: riderId,
    lat: coords.lat,
    lng: coords.lng,
    online_ttl_seconds: RIDER_ONLINE_TTL_SECONDS,
    timestamp: new Date(ts).toISOString(),
  };
}

export async function listPendingRiderOffers(riderId: string): Promise<RiderOffersResponse> {
  const result = await query<PendingRiderOfferRow>(
    `SELECT id, order_id, expires_at
     FROM rider_offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId],
  );

  return {
    offers: result.rows.map((row) => ({
      offer_id: row.id,
      order_id: row.order_id,
      expires_at:
        row.expires_at instanceof Date
          ? row.expires_at.toISOString()
          : new Date(row.expires_at).toISOString(),
    })),
  };
}
