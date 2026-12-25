import { env } from '../../config/env.js';
import { query } from '../../db/pool.js';
import type { OrderStatus, PaymentStatus } from '../orders/orders.schemas.js';
import { getRiderLiveLocation, isRiderOnline } from '../riders/riders.geo.js';
import { calculateOrderEta, type OrderEta } from '../tracking/eta.js';
import type { TrackingRiderLocation } from '../tracking/tracking.pubsub.js';

interface OrderStatusToolRow {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  total: string | number;
  pickup_lat: number | string;
  pickup_lng: number | string;
  dropoff_lat: number | string;
  dropoff_lng: number | string;
  created_at: Date | string;
  accepted_at: Date | string | null;
  ready_at: Date | string | null;
  picked_up_at: Date | string | null;
  delivered_at: Date | string | null;
}

interface OrderEventRow {
  id: string | number;
  from_status: string | null;
  to_status: string;
  actor_role: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
}

interface OrderTimelineMetaRow {
  created_at: Date | string;
  status: OrderStatus;
  delivered_at: Date | string | null;
}

interface OrderWithRiderRow {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  pickup_lat: number | string;
  pickup_lng: number | string;
  dropoff_lat: number | string;
  dropoff_lng: number | string;
  rider_last_lat: number | string | null;
  rider_last_lng: number | string | null;
  rider_last_seen_at: Date | string | null;
}

interface RiderOfferStatusRow {
  status: string;
}

export interface OrderStatusToolResult {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  created_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
}

export interface OrderTimelineEvent {
  id: number;
  from_status: string | null;
  to_status: string;
  actor_role: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface OrderTimelineToolResult {
  order_id: string;
  events: OrderTimelineEvent[];
  elapsed_total_minutes: number;
  elapsed_in_current_status_minutes: number;
}

export interface LiveRiderEtaToolResult {
  order_id: string;
  status: OrderStatus;
  rider_id: string | null;
  rider_online: boolean | null;
  rider_location: TrackingRiderLocation | null;
  location_source: 'redis' | 'postgres_fallback' | 'none';
  eta: OrderEta;
}

export interface DispatchAttemptsToolResult {
  order_id: string;
  total_offers: number;
  pending_offers: number;
  expired_offers: number;
  declined_offers: number;
  accepted_offers: number;
  latest_offer_status: string | null;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toMillis(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function roundMinutes(ms: number): number {
  return Math.round((Math.max(0, ms) / 60_000) * 10) / 10;
}

export async function getOrderStatusTool(
  orderId: string,
): Promise<OrderStatusToolResult | null> {
  const result = await query<OrderStatusToolRow>(
    `SELECT
       id,
       status,
       payment_status,
       rider_id,
       total,
       pickup_lat,
       pickup_lng,
       dropoff_lat,
       dropoff_lng,
       created_at,
       accepted_at,
       ready_at,
       picked_up_at,
       delivered_at
     FROM orders
     WHERE id = $1`,
    [orderId],
  );

  const row = result.rows[0];
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    status: row.status,
    payment_status: row.payment_status,
    rider_id: row.rider_id,
    total: Number(row.total),
    pickup_lat: Number(row.pickup_lat),
    pickup_lng: Number(row.pickup_lng),
    dropoff_lat: Number(row.dropoff_lat),
    dropoff_lng: Number(row.dropoff_lng),
    created_at: toIso(row.created_at),
    accepted_at: row.accepted_at ? toIso(row.accepted_at) : null,
    ready_at: row.ready_at ? toIso(row.ready_at) : null,
    picked_up_at: row.picked_up_at ? toIso(row.picked_up_at) : null,
    delivered_at: row.delivered_at ? toIso(row.delivered_at) : null,
  };
}

export async function getOrderTimelineTool(
  orderId: string,
  nowMs: number = Date.now(),
): Promise<OrderTimelineToolResult> {
  const [eventsResult, metaResult] = await Promise.all([
    query<OrderEventRow>(
      `SELECT id, from_status, to_status, actor_role, metadata, created_at
       FROM order_events
       WHERE order_id = $1
       ORDER BY created_at ASC, id ASC`,
      [orderId],
    ),
    query<OrderTimelineMetaRow>(
      `SELECT created_at, status, delivered_at
       FROM orders
       WHERE id = $1`,
      [orderId],
    ),
  ]);

  const events: OrderTimelineEvent[] = eventsResult.rows.map((row) => ({
    id: Number(row.id),
    from_status: row.from_status,
    to_status: row.to_status,
    actor_role: row.actor_role,
    metadata: row.metadata ?? {},
    created_at: toIso(row.created_at),
  }));

  const meta = metaResult.rows[0];
  const firstEvent = events[0];
  const lastEvent = events[events.length - 1];

  // Anchor elapsed_in_current_status_minutes to the most recent actual status transition
  // so audit-only entries (e.g. payment.succeeded or rider_assigned) do not reset the timer.
  let lastTransitionEvent: OrderTimelineEvent | undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const candidate = events[i]!;
    if (candidate.from_status === null || candidate.from_status !== candidate.to_status) {
      lastTransitionEvent = candidate;
      break;
    }
  }

  const startMs = meta ? toMillis(meta.created_at) : firstEvent ? toMillis(firstEvent.created_at) : nowMs;
  const currentStatus = meta?.status ?? lastEvent?.to_status;
  const isTerminal = currentStatus === 'DELIVERED' || currentStatus === 'CANCELLED';

  if (isTerminal) {
    const endMs = meta?.delivered_at
      ? toMillis(meta.delivered_at)
      : lastEvent
        ? toMillis(lastEvent.created_at)
        : startMs;
    return {
      order_id: orderId,
      events,
      elapsed_total_minutes: roundMinutes(endMs - startMs),
      elapsed_in_current_status_minutes: 0,
    };
  }

  const statusStartMs = lastTransitionEvent ? toMillis(lastTransitionEvent.created_at) : startMs;

  return {
    order_id: orderId,
    events,
    elapsed_total_minutes: roundMinutes(nowMs - startMs),
    elapsed_in_current_status_minutes: roundMinutes(nowMs - statusStartMs),
  };
}

export async function getLiveRiderEtaTool(
  orderId: string,
  nowMs: number = Date.now(),
): Promise<LiveRiderEtaToolResult | null> {
  const result = await query<OrderWithRiderRow>(
    `SELECT
       o.id,
       o.status,
       o.payment_status,
       o.rider_id,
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
    return null;
  }

  let riderOnline: boolean | null = null;
  let riderLocation: TrackingRiderLocation | null = null;
  let locationSource: 'redis' | 'postgres_fallback' | 'none' = 'none';

  if (order.rider_id) {
    if (env.REDIS_URL) {
      try {
        const [online, liveLoc] = await Promise.all([
          isRiderOnline(order.rider_id),
          getRiderLiveLocation(order.rider_id),
        ]);
        riderOnline = online;
        if (liveLoc) {
          riderLocation = liveLoc;
          locationSource = 'redis';
        }
      } catch (err) {
        console.error(`[support] Redis lookup failed for rider ${order.rider_id}:`, err);
      }
    }

    if (!riderLocation && order.rider_last_lat !== null && order.rider_last_lng !== null) {
      const lat = Number(order.rider_last_lat);
      const lng = Number(order.rider_last_lng);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        riderLocation = {
          lat,
          lng,
          ts: order.rider_last_seen_at ? toMillis(order.rider_last_seen_at) : nowMs,
        };
        locationSource = 'postgres_fallback';
      }
    }
  }

  const eta = calculateOrderEta({
    status: order.status,
    pickup: { lat: Number(order.pickup_lat), lng: Number(order.pickup_lng) },
    dropoff: { lat: Number(order.dropoff_lat), lng: Number(order.dropoff_lng) },
    riderLocation,
    speedKmh: riderLocation?.speed_kmh,
    nowMs,
  });

  return {
    order_id: order.id,
    status: order.status,
    rider_id: order.rider_id,
    rider_online: riderOnline,
    rider_location: riderLocation,
    location_source: locationSource,
    eta,
  };
}

export async function getDispatchAttemptsTool(
  orderId: string,
): Promise<DispatchAttemptsToolResult> {
  const result = await query<RiderOfferStatusRow>(
    `SELECT status
     FROM rider_offers
     WHERE order_id = $1
     ORDER BY created_at DESC, id DESC`,
    [orderId],
  );

  let pendingOffers = 0;
  let expiredOffers = 0;
  let declinedOffers = 0;
  let acceptedOffers = 0;

  for (const row of result.rows) {
    if (row.status === 'PENDING') pendingOffers += 1;
    else if (row.status === 'EXPIRED') expiredOffers += 1;
    else if (row.status === 'DECLINED') declinedOffers += 1;
    else if (row.status === 'ACCEPTED') acceptedOffers += 1;
  }

  return {
    order_id: orderId,
    total_offers: result.rows.length,
    pending_offers: pendingOffers,
    expired_offers: expiredOffers,
    declined_offers: declinedOffers,
    accepted_offers: acceptedOffers,
    latest_offer_status: result.rows[0]?.status ?? null,
  };
}
