import { query } from '../../db/pool.js';
import { findNearestOnlineRiders } from '../riders/riders.geo.js';
import {
  DEFAULT_OFFER_EXPIRY_DELAY_MS,
  enqueueDispatchOrder,
  enqueueExpireOffer,
} from './dispatch.queue.js';

const EXPANDING_RADII_KM = [5, 10, 20, 50] as const;
const MAX_DISPATCH_ATTEMPTS = 12;
const DISPATCH_RETRY_DELAY_MS = 5_000;
const NEARBY_CANDIDATE_LIMIT = 50;

interface DispatchOrderRow {
  id: string;
  status: string;
  rider_id: string | null;
  pickup_lat: number | string;
  pickup_lng: number | string;
}

interface IdRow {
  id: string;
}

interface RiderIdRow {
  rider_id: string;
}

interface CreatedOfferRow {
  id: string;
  expires_at: Date | string;
}

interface ExpiredOfferRow {
  order_id: string;
}

export interface DispatchOrderResult {
  dispatched: boolean;
  offerId?: string;
  riderId?: string;
  reason?:
    | 'order_not_found'
    | 'order_not_ready'
    | 'already_assigned'
    | 'active_offer_exists'
    | 'offer_conflict'
    | 'no_eligible_rider';
  retried?: boolean;
}

export interface ExpireOfferResult {
  expired: boolean;
  orderId?: string;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === '23505';
}

export async function processDispatchOrder(
  orderId: string,
  attempt = 1,
): Promise<DispatchOrderResult> {
  // (a) Expire stale pending offers for this order before making dispatch decisions.
  await query(
    `UPDATE rider_offers
     SET status = 'EXPIRED'
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= NOW()`,
    [orderId],
  );

  // (b) Load order and exit early unless READY and unassigned.
  const orderResult = await query<DispatchOrderRow>(
    `SELECT id, status, rider_id, pickup_lat, pickup_lng
     FROM orders
     WHERE id = $1`,
    [orderId],
  );

  const order = orderResult.rows[0];
  if (!order) {
    return { dispatched: false, reason: 'order_not_found' };
  }
  if (order.status !== 'READY') {
    return { dispatched: false, reason: 'order_not_ready' };
  }
  if (order.rider_id !== null) {
    return { dispatched: false, reason: 'already_assigned' };
  }

  // (c) Exit early if an unexpired PENDING offer already exists.
  const activeOfferResult = await query<IdRow>(
    `SELECT id
     FROM rider_offers
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     LIMIT 1`,
    [orderId],
  );
  if (activeOfferResult.rows.length > 0) {
    return { dispatched: false, reason: 'active_offer_exists' };
  }

  // (d) Exclude all riders already tried for this order.
  const triedResult = await query<RiderIdRow>(
    `SELECT rider_id
     FROM rider_offers
     WHERE order_id = $1`,
    [orderId],
  );
  const excludeRiderIds = triedResult.rows.map((row) => row.rider_id);

  // (e) & (f) Search expanding radii and filter against Postgres capacity while preserving GEO distance order.
  let selectedRiderId: string | null = null;
  const pickupLat = Number(order.pickup_lat);
  const pickupLng = Number(order.pickup_lng);

  for (const radiusKm of EXPANDING_RADII_KM) {
    const candidates = await findNearestOnlineRiders({
      lat: pickupLat,
      lng: pickupLng,
      radiusKm,
      limit: NEARBY_CANDIDATE_LIMIT,
      excludeRiderIds,
    });

    if (candidates.length === 0) {
      continue;
    }

    const candidateIds = candidates.map((candidate) => candidate.riderId);
    const eligibleResult = await query<IdRow>(
      `SELECT id
       FROM riders
       WHERE id = ANY($1::uuid[]) AND active_orders < capacity`,
      [candidateIds],
    );

    const eligibleSet = new Set(eligibleResult.rows.map((row) => row.id));
    for (const candidate of candidates) {
      if (eligibleSet.has(candidate.riderId)) {
        selectedRiderId = candidate.riderId;
        break;
      }
    }

    if (selectedRiderId !== null) {
      break;
    }
  }

  // (g) & (h) Create 30s PENDING offer and schedule delayed expiry job.
  if (selectedRiderId !== null) {
    try {
      const insertResult = await query<CreatedOfferRow>(
        `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')
         RETURNING id, expires_at`,
        [orderId, selectedRiderId],
      );

      const offer = insertResult.rows[0]!;
      await enqueueExpireOffer(offer.id, orderId, DEFAULT_OFFER_EXPIRY_DELAY_MS);

      return {
        dispatched: true,
        offerId: offer.id,
        riderId: selectedRiderId,
      };
    } catch (err) {
      if (isUniqueViolation(err)) {
        return { dispatched: false, reason: 'offer_conflict' };
      }
      throw err;
    }
  }

  // (i) Retry when no eligible online rider is available right now.
  const shouldRetry = attempt < MAX_DISPATCH_ATTEMPTS;
  if (shouldRetry) {
    await enqueueDispatchOrder(orderId, attempt + 1, DISPATCH_RETRY_DELAY_MS);
  }

  return {
    dispatched: false,
    reason: 'no_eligible_rider',
    retried: shouldRetry,
  };
}

export async function processExpireOffer(offerId: string): Promise<ExpireOfferResult> {
  const result = await query<ExpiredOfferRow>(
    `UPDATE rider_offers
     SET status = 'EXPIRED'
     WHERE id = $1 AND status = 'PENDING'
     RETURNING order_id`,
    [offerId],
  );

  const expiredRow = result.rows[0];
  if (!expiredRow) {
    return { expired: false };
  }

  await enqueueDispatchOrder(expiredRow.order_id, Date.now());

  return {
    expired: true,
    orderId: expiredRow.order_id,
  };
}
