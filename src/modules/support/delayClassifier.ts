import type { OrderEta } from '../tracking/eta.js';
import type {
  DispatchAttemptsToolResult,
  OrderStatusToolResult,
  OrderTimelineToolResult,
} from './support.tools.js';

export type DelaySeverity = 'none' | 'low' | 'medium' | 'high';

export type DelayCategory =
  | 'DELIVERED'
  | 'CANCELLED'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_ACCEPTANCE_DELAY'
  | 'RESTAURANT_PREP_DELAY'
  | 'DISPATCH_TIMEOUT_CASCADE'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDER_OFFLINE'
  | 'PICKUP_WAIT_DELAY'
  | 'DELIVERY_TRANSIT_DELAY'
  | 'ON_TIME';

export interface DelayClassification {
  delay_category: DelayCategory;
  severity: DelaySeverity;
  signals: string[];
  summary: string;
}

export interface ClassifyOrderDelayInput {
  order: OrderStatusToolResult;
  timeline: OrderTimelineToolResult;
  dispatchAttempts: DispatchAttemptsToolResult;
  riderOnline: boolean | null;
  eta: OrderEta | null;
  nowMs?: number;
}

function minutesSince(isoTimestamp: string | null, fallbackIso: string, nowMs: number): number {
  const ref = isoTimestamp ?? fallbackIso;
  return Math.round((Math.max(0, nowMs - new Date(ref).getTime()) / 60_000) * 10) / 10;
}

export function classifyOrderDelay(input: ClassifyOrderDelayInput): DelayClassification {
  const { order, timeline, dispatchAttempts, riderOnline, eta } = input;
  const nowMs = input.nowMs ?? Date.now();
  const signals: string[] = [];

  if (order.status === 'DELIVERED') {
    signals.push(`Order completed in ${timeline.elapsed_total_minutes} min`);
    return {
      delay_category: 'DELIVERED',
      severity: 'none',
      signals,
      summary: 'Order has been delivered.',
    };
  }

  if (order.status === 'CANCELLED') {
    signals.push('Order status is CANCELLED');
    return {
      delay_category: 'CANCELLED',
      severity: 'none',
      signals,
      summary: 'Order has been cancelled.',
    };
  }

  if (eta) {
    signals.push(`Current ETA: ${eta.eta_minutes} min (${eta.distance_km} km remaining)`);
  }

  if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
    const waited = minutesSince(order.created_at, order.created_at, nowMs);
    signals.push(`Order is PLACED with payment_status=${order.payment_status} (${waited} min elapsed)`);
    return {
      delay_category: 'PAYMENT_PENDING',
      severity: order.payment_status === 'FAILED' ? 'high' : 'medium',
      signals,
      summary:
        order.payment_status === 'FAILED'
          ? 'Payment failed; the restaurant cannot accept the order until payment succeeds.'
          : 'Waiting for payment confirmation before the restaurant can accept the order.',
    };
  }

  if (order.status === 'PLACED' && order.payment_status === 'PAID') {
    const waited = minutesSince(order.created_at, order.created_at, nowMs);
    if (waited > 5) {
      signals.push(`Paid order has been awaiting restaurant acceptance for ${waited} min (>5 min threshold)`);
      return {
        delay_category: 'RESTAURANT_ACCEPTANCE_DELAY',
        severity: waited > 10 ? 'high' : 'medium',
        signals,
        summary: `Restaurant has not accepted this paid order after ${waited} minutes.`,
      };
    }
  }

  if (order.status === 'ACCEPTED') {
    const prepMinutes = minutesSince(order.accepted_at, order.created_at, nowMs);
    if (prepMinutes > 20) {
      signals.push(`Order has been in ACCEPTED/prep state for ${prepMinutes} min (>20 min threshold)`);
      return {
        delay_category: 'RESTAURANT_PREP_DELAY',
        severity: prepMinutes > 35 ? 'high' : 'medium',
        signals,
        summary: `Restaurant preparation is taking longer than expected (${prepMinutes} minutes since acceptance).`,
      };
    }
  }

  if (order.status === 'READY' && order.rider_id === null) {
    const readyMinutes = minutesSince(order.ready_at, order.created_at, nowMs);
    if (dispatchAttempts.expired_offers >= 1) {
      const noun = dispatchAttempts.expired_offers === 1 ? 'offer' : 'offers';
      signals.push(
        `Order is READY with ${dispatchAttempts.expired_offers} expired rider ${noun} (30s timeout cascade)`,
      );
      if (dispatchAttempts.pending_offers > 0) {
        signals.push(`Active pending offer count: ${dispatchAttempts.pending_offers}`);
      }
      return {
        delay_category: 'DISPATCH_TIMEOUT_CASCADE',
        severity: dispatchAttempts.expired_offers >= 2 ? 'high' : 'medium',
        signals,
        summary: `Rider assignment is delayed after ${dispatchAttempts.expired_offers} dispatch ${noun} timed out.`,
      };
    }

    if (readyMinutes > 2) {
      signals.push(`Order has been READY without an assigned rider for ${readyMinutes} min (>2 min threshold)`);
      signals.push(`Total dispatch offers created: ${dispatchAttempts.total_offers}`);
      return {
        delay_category: 'NO_RIDER_AVAILABLE',
        severity: readyMinutes > 6 ? 'high' : 'medium',
        signals,
        summary: `No rider is currently assigned ${readyMinutes} minutes after the order became READY.`,
      };
    }
  }

  if (
    order.rider_id !== null &&
    (order.status === 'READY' || order.status === 'PICKED_UP') &&
    riderOnline === false
  ) {
    signals.push('Assigned rider heartbeat offline (>60s silent)');
    return {
      delay_category: 'RIDER_OFFLINE',
      severity: 'high',
      signals,
      summary: 'The assigned rider appears offline (no heartbeat received in the last 60 seconds).',
    };
  }

  if (order.status === 'READY' && order.rider_id !== null) {
    const readyMinutes = minutesSince(order.ready_at, order.created_at, nowMs);
    if (readyMinutes > 10) {
      signals.push(`Assigned order has been waiting for pickup for ${readyMinutes} min (>10 min threshold)`);
      return {
        delay_category: 'PICKUP_WAIT_DELAY',
        severity: readyMinutes > 18 ? 'high' : 'medium',
        signals,
        summary: `Order has been waiting at the restaurant for pickup for ${readyMinutes} minutes.`,
      };
    }
  }

  if (order.status === 'PICKED_UP') {
    const transitMinutes = minutesSince(order.picked_up_at, order.created_at, nowMs);
    if (transitMinutes > 25) {
      signals.push(`Order has been in transit (PICKED_UP) for ${transitMinutes} min (>25 min threshold)`);
      return {
        delay_category: 'DELIVERY_TRANSIT_DELAY',
        severity: transitMinutes > 40 ? 'high' : 'medium',
        signals,
        summary: `Delivery transit has exceeded 25 minutes (${transitMinutes} minutes since pickup).`,
      };
    }
  }

  signals.push(`Order status is ${order.status} (${timeline.elapsed_in_current_status_minutes} min in current status)`);
  return {
    delay_category: 'ON_TIME',
    severity: 'none',
    signals,
    summary: `Order is progressing normally in status ${order.status}.`,
  };
}
