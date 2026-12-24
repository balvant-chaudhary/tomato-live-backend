import { Router } from 'express';
import { env } from '../../config/env.js';
import { query } from '../../db/pool.js';
import { authenticateHeaderOrQuery, type AuthUser } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';
import { validate } from '../../middleware/validate.js';
import {
  orderIdParamSchema,
  type OrderStatus,
  type PaymentStatus,
} from '../orders/orders.schemas.js';
import { getRiderLiveLocation } from '../riders/riders.geo.js';
import { calculateOrderEta } from './eta.js';
import {
  subscribeOrderTracking,
  type TrackingEventPayload,
  type TrackingRiderLocation,
} from './tracking.pubsub.js';

const HEARTBEAT_INTERVAL_MS = 20_000;

interface TrackableOrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  pickup_lat: number | string;
  pickup_lng: number | string;
  dropoff_lat: number | string;
  dropoff_lng: number | string;
  rider_last_lat: number | string | null;
  rider_last_lng: number | string | null;
  rider_last_seen_at: Date | string | null;
}

function canTrackOrder(order: TrackableOrderRow, user: AuthUser): boolean {
  if (user.role === 'admin') return true;
  if (user.role === 'customer') {
    return order.customer_id === user.actorId || order.customer_id === user.id;
  }
  if (user.role === 'restaurant') return order.restaurant_id === user.actorId;
  if (user.role === 'rider') return order.rider_id !== null && order.rider_id === user.actorId;
  return false;
}

function formatSseDataFrame(payload: TrackingEventPayload): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export const trackingRouter = Router();

trackingRouter.get(
  '/:id/track',
  authenticateHeaderOrQuery,
  validate({ params: orderIdParamSchema }),
  async (req, res) => {
    const { id: orderId } = req.validated?.params as { id: string };

    const result = await query<TrackableOrderRow>(
      `SELECT
         o.id,
         o.customer_id,
         o.restaurant_id,
         o.rider_id,
         o.status,
         o.payment_status,
         o.pickup_lat,
         o.pickup_lng,
         o.dropoff_lat,
         o.dropoff_lng,
         r.last_lat AS rider_last_lat,
         r.last_lng AS rider_last_lng,
         r.last_seen_at AS rider_last_seen_at
       FROM orders o
       LEFT JOIN riders r ON r.id = o.rider_id
       WHERE o.id = $1`,
      [orderId],
    );

    const order = result.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    if (!canTrackOrder(order, req.user!)) {
      throw new AppError(403, 'FORBIDDEN', 'You are not authorized to track this order');
    }

    let riderLocation: TrackingRiderLocation | null = null;
    if (order.rider_id) {
      if (env.REDIS_URL) {
        try {
          riderLocation = await getRiderLiveLocation(order.rider_id);
        } catch (err) {
          console.error(`[tracking] Failed to load live location for rider ${order.rider_id}:`, err);
        }
      }

      if (!riderLocation && order.rider_last_lat !== null && order.rider_last_lng !== null) {
        const lastLat = Number(order.rider_last_lat);
        const lastLng = Number(order.rider_last_lng);
        if (Number.isFinite(lastLat) && Number.isFinite(lastLng)) {
          riderLocation = {
            lat: lastLat,
            lng: lastLng,
            ts: order.rider_last_seen_at
              ? new Date(order.rider_last_seen_at).getTime()
              : Date.now(),
          };
        }
      }
    }

    const pickup = {
      lat: Number(order.pickup_lat),
      lng: Number(order.pickup_lng),
    };
    const dropoff = {
      lat: Number(order.dropoff_lat),
      lng: Number(order.dropoff_lng),
    };
    const nowMs = Date.now();
    const eta = calculateOrderEta({
      status: order.status,
      pickup,
      dropoff,
      riderLocation,
      speedKmh: riderLocation?.speed_kmh,
      nowMs,
    });

    const snapshot: TrackingEventPayload = {
      event: 'snapshot',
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

    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let unsubscribe: (() => Promise<void>) | null = null;

    const cleanup = (): void => {
      if (closed) {
        return;
      }
      closed = true;

      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }

      if (unsubscribe) {
        const fn = unsubscribe;
        unsubscribe = null;
        void fn().catch((err: unknown) => {
          console.error(`[tracking] Failed to unsubscribe from order ${orderId}:`, err);
        });
      }
    };

    req.on('close', cleanup);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    res.write(formatSseDataFrame(snapshot));

    const detach = await subscribeOrderTracking(orderId, (event) => {
      if (!closed && !res.writableEnded) {
        res.write(formatSseDataFrame(event));
      }
    });

    if (closed) {
      await detach().catch(() => undefined);
      return;
    }

    unsubscribe = detach;

    heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded) {
        res.write(': ping\n\n');
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();
  },
);
