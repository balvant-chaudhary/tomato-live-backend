import { query, withTransaction } from '../../db/pool.js';
import type { AuthUser } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';
import {
  formatOrder,
  ORDER_COLUMNS,
  type OrderResponse,
  type OrderRow,
} from '../orders/orders.service.js';
import {
  addRiderActiveOrder,
  findNearestOnlineRiders,
} from '../riders/riders.geo.js';
import { onOrderUpdated } from '../tracking/tracking.hooks.js';
import {
  selectBestDispatchCandidate,
  type RiderBatchCandidateRow,
} from './dispatch.batching.js';
import {
  cancelExpireOfferJob,
  DEFAULT_OFFER_EXPIRY_DELAY_MS,
  enqueueDispatchOrder,
  enqueueExpireOffer,
} from './dispatch.queue.js';
import { calculateZoneSurge } from './dispatch.surge.js';

const NORMAL_RADII_KM = [5, 10, 20, 50] as const;
const SURGE_RADII_KM = [10, 20, 50] as const;
const MAX_DISPATCH_ATTEMPTS = 12;
const DISPATCH_RETRY_DELAY_MS = 5_000;
const NEARBY_CANDIDATE_LIMIT = 50;

interface DispatchOrderRow {
  id: string;
  status: string;
  rider_id: string | null;
  pickup_lat: number | string;
  pickup_lng: number | string;
  dropoff_lat: number | string;
  dropoff_lng: number | string;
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
  batched?: boolean;
  pairedOrderId?: string | null;
  surgeMultiplier?: number;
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
      batched: boolean;
      pairedOrderId: string | null;
      surgeMultiplier: number;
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
    `SELECT id, status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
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

  const pickupLat = Number(order.pickup_lat);
  const pickupLng = Number(order.pickup_lng);
  const dropoffLat = Number(order.dropoff_lat ?? order.pickup_lat);
  const dropoffLng = Number(order.dropoff_lng ?? order.pickup_lng);

  let surgeMultiplier = 1.0;
  try {
    const surge = await calculateZoneSurge(pickupLat, pickupLng);
    surgeMultiplier = surge.surge_multiplier;
  } catch (err) {
    console.warn(`[dispatch] Failed to compute zone surge for order ${orderId}:`, err);
  }

  const radiiKm = surgeMultiplier >= 1.5 ? SURGE_RADII_KM : NORMAL_RADII_KM;

  // (e) & (f) Search expanding radii (wider start during surge), evaluate idle + 2-order batching eligibility.
  let selected: ReturnType<typeof selectBestDispatchCandidate> = null;

  for (const radiusKm of radiiKm) {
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
    const eligibleResult = await query<RiderBatchCandidateRow>(
      `SELECT DISTINCT ON (r.id)
         r.id,
         r.active_orders,
         r.capacity,
         o.id AS existing_order_id,
         o.status AS existing_order_status,
         o.pickup_lat AS existing_pickup_lat,
         o.pickup_lng AS existing_pickup_lng,
         o.dropoff_lat AS existing_dropoff_lat,
         o.dropoff_lng AS existing_dropoff_lng
       FROM riders r
       LEFT JOIN orders o ON o.rider_id = r.id AND o.status = 'READY'
       WHERE r.id = ANY($1::uuid[]) AND r.active_orders < r.capacity
       ORDER BY r.id, o.ready_at ASC NULLS LAST, o.created_at ASC`,
      [candidateIds],
    );

    selected = selectBestDispatchCandidate({
      candidates,
      riderRows: eligibleResult.rows.map((row) => ({
        ...row,
        active_orders: row.active_orders ?? 0,
        capacity: row.capacity ?? 2,
      })),
      newPickup: { lat: pickupLat, lng: pickupLng },
      newDropoff: { lat: dropoffLat, lng: dropoffLng },
      surgeMultiplier,
    });

    if (selected !== null) {
      break;
    }
  }

  // (g) & (h) Create 30s PENDING offer and schedule delayed expiry job.
  if (selected !== null) {
    try {
      const insertResult = await query<CreatedOfferRow>(
        `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')
         RETURNING id, expires_at`,
        [orderId, selected.riderId],
      );

      const offer = insertResult.rows[0]!;
      await enqueueExpireOffer(offer.id, orderId, DEFAULT_OFFER_EXPIRY_DELAY_MS);

      return {
        dispatched: true,
        offerId: offer.id,
        riderId: selected.riderId,
        batched: selected.batched,
        pairedOrderId: selected.pairedOrderId,
        surgeMultiplier,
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
    surgeMultiplier,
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
    const previousActiveOrders = Number(rider.active_orders);
    if (previousActiveOrders >= Number(rider.capacity)) {
      throw new AppError(
        409,
        'RIDER_AT_CAPACITY',
        'Rider is already at maximum active order capacity',
      );
    }

    // Detect 2-order batching inside the locked transaction only when rider already holds an active order.
    let pairedOrderId: string | null = null;
    if (previousActiveOrders >= 1) {
      const pairedResult = await client.query<IdRow>(
        `SELECT id
         FROM orders
         WHERE rider_id = $1 AND status = 'READY' AND id <> $2
         ORDER BY ready_at ASC NULLS LAST, created_at ASC
         LIMIT 1`,
        [riderId, offer.order_id],
      );
      pairedOrderId = pairedResult.rows[0]?.id ?? null;
    }

    let surgeMultiplier: number;
    try {
      const surge = await calculateZoneSurge(Number(order.pickup_lat), Number(order.pickup_lng));
      surgeMultiplier = surge.surge_multiplier;
    } catch {
      surgeMultiplier = 1.0;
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

    const metadata: Record<string, unknown> = {
      event: 'rider_assigned',
      offer_id: offerId,
      rider_id: riderId,
      surge_multiplier: surgeMultiplier,
    };
    if (pairedOrderId) {
      metadata.batched = true;
      metadata.paired_order_id = pairedOrderId;
    }

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, 'READY', 'READY', $2, $3, $4::jsonb)`,
      [offer.order_id, user.id, user.role, JSON.stringify(metadata)],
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
      batched: Boolean(pairedOrderId),
      pairedOrderId,
      surgeMultiplier,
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
    await addRiderActiveOrder(riderId, txResult.order.id);
  } catch (err) {
    console.error(
      `[dispatch] Failed to track active order ${txResult.order.id} for rider ${riderId}:`,
      err,
    );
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
      surge_multiplier: txResult.surgeMultiplier,
      ...(txResult.batched ? { batched: true, paired_order_id: txResult.pairedOrderId } : {}),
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
