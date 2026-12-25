import { env } from '../../config/env.js';
import { query } from '../../db/pool.js';
import type { OrderStatus, PaymentStatus } from '../orders/orders.schemas.js';
import {
  getRiderActiveOrderIds,
  getRiderLiveLocation,
  removeRiderActiveOrder,
} from '../riders/riders.geo.js';
import { calculateOrderEta } from './eta.js';
import {
  publishOrderTrackingEvent,
  type TrackingEventPayload,
  type TrackingRiderLocation,
} from './tracking.pubsub.js';

export interface RiderLocationEvent {
  lat: number;
  lng: number;
  heading?: number;
  speed_kmh?: number;
  ts: number;
}

interface TrackingOrderRow {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  pickup_lat: number | string;
  pickup_lng: number | string;
  dropoff_lat: number | string;
  dropoff_lng: number | string;
}

function buildOrderTrackingPayload(
  order: TrackingOrderRow,
  event: string,
  riderLocation: TrackingRiderLocation | null,
  nowMs: number,
  metadata?: Record<string, unknown>,
): TrackingEventPayload {
  const pickup = {
    lat: Number(order.pickup_lat),
    lng: Number(order.pickup_lng),
  };
  const dropoff = {
    lat: Number(order.dropoff_lat),
    lng: Number(order.dropoff_lng),
  };
  const eta = calculateOrderEta({
    status: order.status,
    pickup,
    dropoff,
    riderLocation,
    speedKmh: riderLocation?.speed_kmh,
    nowMs,
  });

  const payload: TrackingEventPayload = {
    event,
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    rider_location: riderLocation,
    pickup,
    dropoff,
    eta,
    timestamp: new Date(nowMs).toISOString(),
  };

  if (metadata !== undefined) {
    payload.metadata = metadata;
  }

  return payload;
}

/**
 * Tracking hook invoked after a rider location ping is recorded in Redis.
 * Publishes updated coordinates and dynamic ETA to all active orders assigned to the rider.
 */
export async function onRiderLocationUpdated(
  riderId: string,
  coords: RiderLocationEvent,
): Promise<void> {
  try {
    let activeOrders: TrackingOrderRow[];

    if (env.REDIS_URL) {
      const activeOrderIds = await getRiderActiveOrderIds(riderId);
      if (activeOrderIds.length === 0) {
        return;
      }

      const result = await query<TrackingOrderRow>(
        `SELECT id, status, payment_status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
         FROM orders
         WHERE id = ANY($1::uuid[]) AND status IN ('READY', 'PICKED_UP')`,
        [activeOrderIds],
      );
      activeOrders = result.rows;

      const stillActiveSet = new Set(activeOrders.map((order) => order.id));
      const staleOrderIds = activeOrderIds.filter((id) => !stillActiveSet.has(id));
      if (staleOrderIds.length > 0) {
        await Promise.all(
          staleOrderIds.map((staleId) =>
            removeRiderActiveOrder(riderId, staleId).catch((err: unknown) => {
              console.error(
                `[tracking] Failed to prune stale active order ${staleId} for rider ${riderId}:`,
                err,
              );
            }),
          ),
        );
      }
    } else {
      const result = await query<TrackingOrderRow>(
        `SELECT id, status, payment_status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
         FROM orders
         WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
        [riderId],
      );
      activeOrders = result.rows;
    }

    if (activeOrders.length === 0) {
      return;
    }

    const riderLocation: TrackingRiderLocation = {
      lat: coords.lat,
      lng: coords.lng,
      ts: coords.ts,
    };
    if (coords.heading !== undefined) {
      riderLocation.heading = coords.heading;
    }
    if (coords.speed_kmh !== undefined) {
      riderLocation.speed_kmh = coords.speed_kmh;
    }

    await Promise.all(
      activeOrders.map((order) =>
        publishOrderTrackingEvent(
          order.id,
          buildOrderTrackingPayload(order, 'rider_location', riderLocation, coords.ts),
        ),
      ),
    );
  } catch (err) {
    console.error(`[tracking] onRiderLocationUpdated failed for rider ${riderId}:`, err);
  }
}

/**
 * Tracking hook invoked after an order status change or rider assignment commits.
 * Publishes the updated order snapshot and recalculated ETA over Redis Pub/Sub.
 */
export async function onOrderUpdated(
  orderId: string,
  eventType: string,
  payload?: Record<string, unknown>,
): Promise<void> {
  try {
    const result = await query<TrackingOrderRow>(
      `SELECT id, status, payment_status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
       FROM orders
       WHERE id = $1`,
      [orderId],
    );

    const order = result.rows[0];
    if (!order) {
      return;
    }

    let riderLocation: TrackingRiderLocation | null = null;
    if (order.rider_id && env.REDIS_URL) {
      try {
        riderLocation = await getRiderLiveLocation(order.rider_id);
      } catch (err) {
        console.error(`[tracking] Failed to load live location for rider ${order.rider_id}:`, err);
      }
    }

    const nowMs = Date.now();
    await publishOrderTrackingEvent(
      order.id,
      buildOrderTrackingPayload(order, eventType, riderLocation, nowMs, payload),
    );
  } catch (err) {
    console.error(`[tracking] onOrderUpdated failed for order ${orderId}:`, err);
  }
}
