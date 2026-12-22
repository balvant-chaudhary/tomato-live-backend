import { withTransaction } from '../../db/pool.js';
import { AppError } from '../../middleware/errorHandler.js';
import type { OrderStatus, PaymentStatus } from '../orders/orders.schemas.js';
import type { PaymentWebhookPayload } from './payments.schemas.js';

interface LockedOrderPaymentRow {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
}

export interface PaymentWebhookResult {
  received: true;
  duplicate: boolean;
  event_id: string;
  order_id?: string;
  payment_status?: PaymentStatus;
}

export async function processPaymentWebhook(
  payload: PaymentWebhookPayload,
): Promise<PaymentWebhookResult> {
  return withTransaction(async (client) => {
    const insertEventResult = await client.query<{ event_id: string }>(
      `INSERT INTO webhook_events (event_id, event_type, payload)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [payload.id, payload.type, JSON.stringify(payload)],
    );

    if (insertEventResult.rows.length === 0) {
      return {
        received: true,
        duplicate: true,
        event_id: payload.id,
      };
    }

    const orderResult = await client.query<LockedOrderPaymentRow>(
      `SELECT id, status, payment_status
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [payload.data.order_id],
    );

    const order = orderResult.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    let updatedPaymentStatus: PaymentStatus = order.payment_status;

    if (payload.type === 'payment.succeeded') {
      await client.query(
        `UPDATE orders
         SET payment_status = 'PAID'
         WHERE id = $1`,
        [order.id],
      );
      updatedPaymentStatus = 'PAID';

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, $2, $2, NULL, 'system', $3::jsonb)`,
        [
          order.id,
          order.status,
          JSON.stringify({
            event: 'payment.succeeded',
            webhook_event_id: payload.id,
            amount: payload.data.amount,
          }),
        ],
      );
    } else if (payload.type === 'payment.failed') {
      if (order.payment_status === 'PENDING') {
        await client.query(
          `UPDATE orders
           SET payment_status = 'FAILED'
           WHERE id = $1`,
          [order.id],
        );
        updatedPaymentStatus = 'FAILED';
      }

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, $2, $2, NULL, 'system', $3::jsonb)`,
        [
          order.id,
          order.status,
          JSON.stringify({
            event: 'payment.failed',
            webhook_event_id: payload.id,
            amount: payload.data.amount,
          }),
        ],
      );
    }

    return {
      received: true,
      duplicate: false,
      event_id: payload.id,
      order_id: order.id,
      payment_status: updatedPaymentStatus,
    };
  });
}
