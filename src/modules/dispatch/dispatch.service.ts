import { query, withTransaction } from '../../db/pool.js';
import type { AuthUser } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';
import {
  formatOrder,
  ORDER_COLUMNS,
  type OrderResponse,
  type OrderRow,
} from '../orders/orders.service.js';
import { findNearestOnlineRiders } from '../riders/riders.geo.js';
import { onOrderUpdated } from '../tracking/tracking.hooks.js';
import {
  cancelExpireOfferJob,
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

interface LockedOfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'DECLINED' | 'CANCELLED';
  expires_at: Date | string;
  is_expired: boolean;
}

interface LockedRiderCapacityRow {
  id: string;
  capacity: number;
  active_orders: number;
}

interface UpdatedRiderCapacityRow {
  active_orders: number;
  capacity: number;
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

export interface AcceptOfferResponse {
  accepted: true;
  offer_id: string;
  order: OrderResponse;
  rider: {
    id: string;
    active_orders: number;
    capacity: number;
  };
}

type AcceptOfferTxResult =
  | { outcome: 'expired'; orderId: string }
  | {
      outcome: 'accepted';
      offerId: string;
      order: OrderResponse;
      rider: { id: string; active_orders: number; capacity: number };
    };

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === '23505';
}

export async function processDispatchOrder(
  orderId: string,
  attempt = 1,
  cascadeKey = 'init',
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
    await enqueueDispatchOrder(orderId, attempt + 1, DISPATCH_RETRY_DELAY_MS, cascadeKey);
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

  // Reset retry attempt to 1 while using offerId as a unique cascadeKey so the new
  // cascade gets its own BullMQ jobId and still retries up to MAX_DISPATCH_ATTEMPTS.
  await enqueueDispatchOrder(expiredRow.order_id, 1, 0, offerId);

  return {
    expired: true,
    orderId: expiredRow.order_id,
  };
}

export async function acceptRiderOffer(
  riderId: string,
  offerId: string,
  user: AuthUser,
): Promise<AcceptOfferResponse> {
  const txResult = await withTransaction<AcceptOfferTxResult>(async (client) => {
    // (a) Lock the offer row first and check expiry against PostgreSQL's clock.
    const offerResult = await client.query<LockedOfferRow>(
      `SELECT id, order_id, rider_id, status, expires_at, (expires_at <= NOW()) AS is_expired
       FROM rider_offers
       WHERE id = $1 AND rider_id = $2
       FOR UPDATE`,
      [offerId, riderId],
    );

    const offer = offerResult.rows[0];
    if (!offer) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    }

    // (b) Strict post-timeout rejection: commit EXPIRED before returning 409.
    if (offer.status === 'PENDING' && offer.is_expired) {
      await client.query(
        `UPDATE rider_offers
         SET status = 'EXPIRED'
         WHERE id = $1`,
        [offerId],
      );
      return { outcome: 'expired', orderId: offer.order_id };
    }

    if (offer.status === 'EXPIRED') {
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
    }

    if (offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_NOT_PENDING', 'Offer is no longer pending');
    }

    // (c) Deterministic lock order matching orders.service.ts: orders FIRST, riders SECOND.
    const orderResult = await client.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS}
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [offer.order_id],
    );

    const order = orderResult.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    if (order.status !== 'READY') {
      throw new AppError(409, 'ORDER_NOT_READY', 'Order is not ready for rider assignment');
    }
    if (order.rider_id !== null) {
      throw new AppError(
        409,
        'ORDER_ALREADY_ASSIGNED',
        'Order has already been assigned to a rider',
      );
    }

    const riderResult = await client.query<LockedRiderCapacityRow>(
      `SELECT id, capacity, active_orders
       FROM riders
       WHERE id = $1
       FOR UPDATE`,
      [riderId],
    );

    const rider = riderResult.rows[0];
    if (!rider) {
      throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
    }
    if (Number(rider.active_orders) >= Number(rider.capacity)) {
      throw new AppError(
        409,
        'RIDER_AT_CAPACITY',
        'Rider is already at maximum active order capacity',
      );
    }

    // (d) Atomically commit assignment, capacity increment, and audit event.
    await client.query(
      `UPDATE rider_offers
       SET status = 'ACCEPTED'
       WHERE id = $1`,
      [offerId],
    );

    const updatedOrderResult = await client.query<OrderRow>(
      `UPDATE orders
       SET rider_id = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING ${ORDER_COLUMNS}`,
      [offer.order_id, riderId],
    );

    const updatedRiderResult = await client.query<UpdatedRiderCapacityRow>(
      `UPDATE riders
       SET active_orders = active_orders + 1
       WHERE id = $1
       RETURNING active_orders, capacity`,
      [riderId],
    );

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, 'READY', 'READY', $2, $3, $4::jsonb)`,
      [
        offer.order_id,
        user.id,
        user.role,
        JSON.stringify({
          event: 'rider_assigned',
          offer_id: offerId,
          rider_id: riderId,
        }),
      ],
    );

    const updatedOrder = updatedOrderResult.rows[0]!;
    const updatedRider = updatedRiderResult.rows[0]!;

    return {
      outcome: 'accepted',
      offerId,
      order: formatOrder(updatedOrder),
      rider: {
        id: riderId,
        active_orders: Number(updatedRider.active_orders),
        capacity: Number(updatedRider.capacity),
      },
    };
  });

  if (txResult.outcome === 'expired') {
    try {
      await enqueueDispatchOrder(txResult.orderId, 1, 0, offerId);
    } catch (err) {
      console.error(`[dispatch] Failed to cascade expired offer ${offerId}:`, err);
    }
    throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired');
  }

  try {
    await cancelExpireOfferJob(offerId);
  } catch (err) {
    console.error(`[dispatch] Failed to cancel expire-offer job for ${offerId}:`, err);
  }

  try {
    await onOrderUpdated(txResult.order.id, 'rider_assigned', {
      rider_id: riderId,
      offer_id: offerId,
    });
  } catch (err) {
    console.error(`[dispatch] onOrderUpdated hook failed for order ${txResult.order.id}:`, err);
  }

  return {
    accepted: true,
    offer_id: txResult.offerId,
    order: txResult.order,
    rider: txResult.rider,
  };
}
