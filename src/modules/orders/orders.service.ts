import crypto from 'node:crypto';
import { query, withTransaction } from '../../db/pool.js';
import type { AuthUser } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';
import { onOrderReady } from '../dispatch/dispatch.hooks.js';
import { removeRiderActiveOrder } from '../riders/riders.geo.js';
import { onOrderUpdated } from '../tracking/tracking.hooks.js';
import type {
  NormalizedCreateOrderInput,
  NormalizedOrderItem,
  OrderStatus,
  OrderTransitionTarget,
  PaymentStatus,
} from './orders.schemas.js';

const CREATE_ORDER_ENDPOINT = 'POST /api/orders';
const DEFAULT_DROPOFF_OFFSET_DEGREES = 0.01;

export const ORDER_COLUMNS = `
  id,
  customer_id,
  restaurant_id,
  rider_id,
  status,
  payment_status,
  total,
  items,
  pickup_lat,
  pickup_lng,
  dropoff_lat,
  dropoff_lng,
  created_at,
  updated_at,
  ready_at,
  accepted_at,
  picked_up_at,
  delivered_at
`;

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: string | number;
  items: NormalizedOrderItem[];
  pickup_lat: number | string;
  pickup_lng: number | string;
  dropoff_lat: number | string;
  dropoff_lng: number | string;
  created_at: Date | string;
  updated_at: Date | string;
  ready_at: Date | string | null;
  accepted_at: Date | string | null;
  picked_up_at: Date | string | null;
  delivered_at: Date | string | null;
}

interface OrderEventRow {
  id: string | number;
  order_id: string;
  from_status: string | null;
  to_status: string;
  actor_id: string | null;
  actor_role: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
}

interface RestaurantCoordsRow {
  id: string;
  lat: number | string;
  lng: number | string;
}

interface IdempotencyKeyRow {
  key: string;
  user_id: string | null;
  endpoint: string;
  request_hash: string;
  status_code: number;
  response_body: OrderResponse;
}

export interface OrderEventResponse {
  id: number;
  order_id: string;
  from_status: string | null;
  to_status: string;
  actor_id: string | null;
  actor_role: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface OrderResponse {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: NormalizedOrderItem[];
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  created_at: string;
  updated_at: string;
  ready_at: string | null;
  accepted_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
}

export interface OrderDetailResponse extends OrderResponse {
  events: OrderEventResponse[];
}

export interface CreateOrderResult {
  statusCode: number;
  body: OrderResponse;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function formatOrder(row: OrderRow): OrderResponse {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    items: Array.isArray(row.items) ? row.items : [],
    pickup_lat: Number(row.pickup_lat),
    pickup_lng: Number(row.pickup_lng),
    dropoff_lat: Number(row.dropoff_lat),
    dropoff_lng: Number(row.dropoff_lng),
    created_at: toIsoString(row.created_at),
    updated_at: toIsoString(row.updated_at),
    ready_at: row.ready_at ? toIsoString(row.ready_at) : null,
    accepted_at: row.accepted_at ? toIsoString(row.accepted_at) : null,
    picked_up_at: row.picked_up_at ? toIsoString(row.picked_up_at) : null,
    delivered_at: row.delivered_at ? toIsoString(row.delivered_at) : null,
  };
}

function formatOrderEvent(row: OrderEventRow): OrderEventResponse {
  return {
    id: Number(row.id),
    order_id: row.order_id,
    from_status: row.from_status,
    to_status: row.to_status,
    actor_id: row.actor_id,
    actor_role: row.actor_role,
    metadata: row.metadata ?? {},
    created_at: toIsoString(row.created_at),
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (typeof value === 'object' && value !== null) {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalize(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function hashOrderPayload(input: NormalizedCreateOrderInput): string {
  const serialized = JSON.stringify(canonicalize(input));
  return crypto.createHash('sha256').update(serialized).digest('hex');
}

function canViewOrder(order: OrderRow, user: AuthUser): boolean {
  if (user.role === 'admin') return true;
  if (user.role === 'customer') return order.customer_id === user.actorId || order.customer_id === user.id;
  if (user.role === 'restaurant') return order.restaurant_id === user.actorId;
  if (user.role === 'rider') return order.rider_id !== null && order.rider_id === user.actorId;
  return false;
}

const ALLOWED_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderTransitionTarget[]>> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

function assertTransitionAuthorization(
  order: OrderRow,
  targetStatus: OrderTransitionTarget,
  user: AuthUser,
): void {
  const fromStatus = order.status;

  if (
    (fromStatus === 'PLACED' && targetStatus === 'ACCEPTED') ||
    (fromStatus === 'ACCEPTED' && targetStatus === 'READY') ||
    (fromStatus === 'ACCEPTED' && targetStatus === 'CANCELLED') ||
    (fromStatus === 'READY' && targetStatus === 'CANCELLED')
  ) {
    const isOwningRestaurant = user.role === 'restaurant' && order.restaurant_id === user.actorId;
    if (user.role !== 'admin' && !isOwningRestaurant) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Only the owning restaurant or an admin can transition an order from ${fromStatus} to ${targetStatus}`,
      );
    }
    return;
  }

  if (fromStatus === 'PLACED' && targetStatus === 'CANCELLED') {
    const isOwningCustomer =
      user.role === 'customer' && (order.customer_id === user.actorId || order.customer_id === user.id);
    const isOwningRestaurant = user.role === 'restaurant' && order.restaurant_id === user.actorId;
    if (user.role !== 'admin' && !isOwningCustomer && !isOwningRestaurant) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Only the owning customer, owning restaurant, or an admin can cancel a placed order',
      );
    }
    return;
  }

  if (
    (fromStatus === 'READY' && targetStatus === 'PICKED_UP') ||
    (fromStatus === 'PICKED_UP' && targetStatus === 'DELIVERED')
  ) {
    if (user.role !== 'admin' && user.role !== 'rider') {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Only the assigned rider or an admin can transition an order from ${fromStatus} to ${targetStatus}`,
      );
    }
    if (!order.rider_id) {
      throw new AppError(
        409,
        'RIDER_NOT_ASSIGNED',
        `Cannot transition order from ${fromStatus} to ${targetStatus} without an assigned rider`,
      );
    }
    if (user.role === 'rider' && order.rider_id !== user.actorId) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Only the assigned rider or an admin can update this order',
      );
    }
  }
}

export async function createOrder(
  input: NormalizedCreateOrderInput,
  user: AuthUser,
  idempotencyKey?: string,
): Promise<CreateOrderResult> {
  const normalizedKey = idempotencyKey?.trim();
  const requestHash = normalizedKey ? hashOrderPayload(input) : null;

  return withTransaction(async (client) => {
    if (normalizedKey && requestHash) {
      // Reserve the key atomically. Concurrent duplicates block on the PK conflict
      // until the winning transaction commits or rolls back.
      const reserveResult = await client.query<{ key: string }>(
        `INSERT INTO idempotency_keys (key, user_id, endpoint, request_hash, status_code, response_body)
         VALUES ($1, $2, $3, $4, 0, '{}'::jsonb)
         ON CONFLICT (key) DO NOTHING
         RETURNING key`,
        [normalizedKey, user.id, CREATE_ORDER_ENDPOINT, requestHash],
      );

      if (reserveResult.rows.length === 0) {
        const existingResult = await client.query<IdempotencyKeyRow>(
          `SELECT key, user_id, endpoint, request_hash, status_code, response_body
           FROM idempotency_keys
           WHERE key = $1
           FOR UPDATE`,
          [normalizedKey],
        );

        const existing = existingResult.rows[0];
        if (
          !existing ||
          existing.user_id !== user.id ||
          existing.endpoint !== CREATE_ORDER_ENDPOINT ||
          existing.request_hash !== requestHash
        ) {
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key has already been used with a different request payload or user',
          );
        }

        return {
          statusCode: existing.status_code,
          body: existing.response_body,
        };
      }
    }

    const restaurantResult = await client.query<RestaurantCoordsRow>(
      `SELECT id, lat, lng
       FROM restaurants
       WHERE id = $1`,
      [input.restaurant_id],
    );

    const restaurant = restaurantResult.rows[0];
    if (!restaurant) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    }

    const pickupLat = Number(restaurant.lat);
    const pickupLng = Number(restaurant.lng);
    const dropoffLat =
      input.dropoff?.lat ?? clamp(pickupLat + DEFAULT_DROPOFF_OFFSET_DEGREES, -90, 90);
    const dropoffLng =
      input.dropoff?.lng ?? clamp(pickupLng + DEFAULT_DROPOFF_OFFSET_DEGREES, -180, 180);

    const orderResult = await client.query<OrderRow>(
      `INSERT INTO orders (
         customer_id,
         restaurant_id,
         status,
         payment_status,
         total,
         items,
         pickup_lat,
         pickup_lng,
         dropoff_lat,
         dropoff_lng
       )
       VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4::jsonb, $5, $6, $7, $8)
       RETURNING ${ORDER_COLUMNS}`,
      [
        user.id,
        restaurant.id,
        input.total,
        JSON.stringify(input.items),
        pickupLat,
        pickupLng,
        dropoffLat,
        dropoffLng,
      ],
    );

    const createdOrder = orderResult.rows[0]!;

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, NULL, 'PLACED', $2, $3, '{}'::jsonb)`,
      [createdOrder.id, user.id, user.role],
    );

    const responseBody = formatOrder(createdOrder);

    if (normalizedKey) {
      await client.query(
        `UPDATE idempotency_keys
         SET status_code = $2, response_body = $3::jsonb
         WHERE key = $1`,
        [normalizedKey, 201, JSON.stringify(responseBody)],
      );
    }

    return {
      statusCode: 201,
      body: responseBody,
    };
  });
}

export async function getOrderById(orderId: string, user: AuthUser): Promise<OrderDetailResponse> {
  const orderResult = await query<OrderRow>(
    `SELECT ${ORDER_COLUMNS}
     FROM orders
     WHERE id = $1`,
    [orderId],
  );

  const order = orderResult.rows[0];
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  if (!canViewOrder(order, user)) {
    throw new AppError(403, 'FORBIDDEN', 'You are not authorized to view this order');
  }

  const eventsResult = await query<OrderEventRow>(
    `SELECT id, order_id, from_status, to_status, actor_id, actor_role, metadata, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC, id ASC`,
    [orderId],
  );

  return {
    ...formatOrder(order),
    events: eventsResult.rows.map(formatOrderEvent),
  };
}

export async function transitionOrderStatus(
  orderId: string,
  targetStatus: OrderTransitionTarget,
  user: AuthUser,
): Promise<OrderResponse> {
  const { order: updatedOrder, shouldTriggerReadyHook } = await withTransaction(async (client) => {
    const existingResult = await client.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS}
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId],
    );

    const order = existingResult.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const fromStatus = order.status;
    const allowedTargets = ALLOWED_TRANSITIONS[fromStatus];
    if (!allowedTargets.includes(targetStatus)) {
      throw new AppError(
        409,
        'ILLEGAL_STATE_TRANSITION',
        `Cannot transition order from ${fromStatus} to ${targetStatus}`,
      );
    }

    assertTransitionAuthorization(order, targetStatus, user);

    if (fromStatus === 'PLACED' && targetStatus === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order must be paid before the restaurant can accept it',
      );
    }

    const updateResult = await client.query<OrderRow>(
      `UPDATE orders
       SET
         status = $2::text,
         accepted_at = CASE WHEN $2::text = 'ACCEPTED' THEN NOW() ELSE accepted_at END,
         ready_at = CASE WHEN $2::text = 'READY' THEN NOW() ELSE ready_at END,
         picked_up_at = CASE WHEN $2::text = 'PICKED_UP' THEN NOW() ELSE picked_up_at END,
         delivered_at = CASE WHEN $2::text = 'DELIVERED' THEN NOW() ELSE delivered_at END
       WHERE id = $1
       RETURNING ${ORDER_COLUMNS}`,
      [orderId, targetStatus],
    );

    const updated = updateResult.rows[0]!;

    if (fromStatus === 'PICKED_UP' && targetStatus === 'DELIVERED' && order.rider_id) {
      await client.query(
        `SELECT id FROM riders WHERE id = $1 FOR UPDATE`,
        [order.rider_id],
      );
      await client.query(
        `UPDATE riders
         SET active_orders = GREATEST(active_orders - 1, 0)
         WHERE id = $1`,
        [order.rider_id],
      );
    } else if (fromStatus === 'READY' && targetStatus === 'CANCELLED') {
      await client.query(
        `UPDATE rider_offers
         SET status = 'CANCELLED'
         WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      );

      if (order.rider_id) {
        await client.query(
          `SELECT id FROM riders WHERE id = $1 FOR UPDATE`,
          [order.rider_id],
        );
        await client.query(
          `UPDATE riders
           SET active_orders = GREATEST(active_orders - 1, 0)
           WHERE id = $1`,
          [order.rider_id],
        );
      }
    }

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, $2, $3, $4, $5, '{}'::jsonb)`,
      [orderId, fromStatus, targetStatus, user.id, user.role],
    );

    return {
      order: formatOrder(updated),
      shouldTriggerReadyHook: fromStatus === 'ACCEPTED' && targetStatus === 'READY',
    };
  });

  if (
    updatedOrder.rider_id &&
    (updatedOrder.status === 'DELIVERED' || updatedOrder.status === 'CANCELLED')
  ) {
    try {
      await removeRiderActiveOrder(updatedOrder.rider_id, updatedOrder.id);
    } catch (err) {
      console.error(
        `[orders] Failed to remove active order ${updatedOrder.id} for rider ${updatedOrder.rider_id}:`,
        err,
      );
    }
  }

  try {
    await onOrderUpdated(updatedOrder.id, 'status_changed', {
      status: updatedOrder.status,
      rider_id: updatedOrder.rider_id,
    });
  } catch (err) {
    console.error(`[orders] onOrderUpdated hook failed for order ${updatedOrder.id}:`, err);
  }

  if (shouldTriggerReadyHook) {
    try {
      await onOrderReady(updatedOrder.id);
    } catch (err) {
      console.error(`[orders] onOrderReady hook failed for order ${updatedOrder.id}:`, err);
    }
  }

  return updatedOrder;
}
