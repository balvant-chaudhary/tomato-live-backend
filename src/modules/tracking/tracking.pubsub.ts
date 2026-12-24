import type { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { getRedisPublisher, getRedisSubscriber } from '../../redis/client.js';
import type { OrderStatus, PaymentStatus } from '../orders/orders.schemas.js';
import type { GeoPoint, OrderEta } from './eta.js';

export type TrackingEventName =
  | 'snapshot'
  | 'status_changed'
  | 'rider_assigned'
  | 'rider_location'
  | (string & {});

export interface TrackingRiderLocation {
  lat: number;
  lng: number;
  ts: number;
  heading?: number;
  speed_kmh?: number;
}

export interface TrackingEventPayload {
  event: TrackingEventName;
  order_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  rider_location: TrackingRiderLocation | null;
  pickup: GeoPoint;
  dropoff: GeoPoint;
  eta: OrderEta;
  metadata?: Record<string, unknown>;
  timestamp: string;
}

export type TrackingEventListener = (message: TrackingEventPayload) => void;

export function orderTrackingChannel(orderId: string): string {
  return `order:${orderId}`;
}

const channelListeners = new Map<string, Set<TrackingEventListener>>();
const pendingSubscriptions = new Map<string, Promise<void>>();
let attachedSubscriber: Redis | null = null;

function dispatchToListeners(channel: string, message: TrackingEventPayload): void {
  const listeners = channelListeners.get(channel);
  if (!listeners || listeners.size === 0) {
    return;
  }

  for (const listener of listeners) {
    try {
      listener(message);
    } catch (err) {
      console.error(`[tracking:pubsub] Listener error on channel ${channel}:`, err);
    }
  }
}

const handleRedisMessage = (channel: string, rawMessage: string): void => {
  const listeners = channelListeners.get(channel);
  if (!listeners || listeners.size === 0) {
    return;
  }

  let parsed: TrackingEventPayload;
  try {
    parsed = JSON.parse(rawMessage) as TrackingEventPayload;
  } catch (err) {
    console.error(`[tracking:pubsub] Malformed JSON on channel ${channel}:`, err);
    return;
  }

  dispatchToListeners(channel, parsed);
};

async function getConnectedSubscriber(): Promise<Redis> {
  const subscriber = getRedisSubscriber();
  if (attachedSubscriber !== subscriber) {
    if (attachedSubscriber && typeof attachedSubscriber.off === 'function') {
      attachedSubscriber.off('message', handleRedisMessage);
    }
    subscriber.on('message', handleRedisMessage);
    attachedSubscriber = subscriber;
  }

  if (subscriber.status === 'wait') {
    await subscriber.connect();
  }
  return subscriber;
}

async function getConnectedPublisher(): Promise<Redis> {
  const publisher = getRedisPublisher();
  if (publisher.status === 'wait') {
    await publisher.connect();
  }
  return publisher;
}

export async function publishOrderTrackingEvent(
  orderId: string,
  event: TrackingEventPayload,
): Promise<void> {
  const channel = orderTrackingChannel(orderId);

  if (!env.REDIS_URL) {
    dispatchToListeners(channel, event);
    return;
  }

  const publisher = await getConnectedPublisher();
  await publisher.publish(channel, JSON.stringify(event));
}

export async function subscribeOrderTracking(
  orderId: string,
  listener: TrackingEventListener,
): Promise<() => Promise<void>> {
  const channel = orderTrackingChannel(orderId);
  let listeners = channelListeners.get(channel);
  const isFirstSubscriber = !listeners;

  if (!listeners) {
    listeners = new Set<TrackingEventListener>();
    channelListeners.set(channel, listeners);
  }
  listeners.add(listener);

  let unsubscribed = false;
  const unsubscribe = async (): Promise<void> => {
    if (unsubscribed) {
      return;
    }
    unsubscribed = true;

    const current = channelListeners.get(channel);
    if (!current) {
      return;
    }

    current.delete(listener);
    if (current.size > 0) {
      return;
    }

    channelListeners.delete(channel);
    pendingSubscriptions.delete(channel);

    if (env.REDIS_URL) {
      const subscriber = await getConnectedSubscriber();
      await subscriber.unsubscribe(channel);
    }
  };

  if (env.REDIS_URL) {
    if (isFirstSubscriber) {
      const subscribePromise = (async () => {
        const subscriber = await getConnectedSubscriber();
        await subscriber.subscribe(channel);
      })();
      pendingSubscriptions.set(channel, subscribePromise);

      try {
        await subscribePromise;
      } catch (err) {
        await unsubscribe().catch(() => undefined);
        throw err;
      } finally {
        if (pendingSubscriptions.get(channel) === subscribePromise) {
          pendingSubscriptions.delete(channel);
        }
      }
    } else {
      const inFlight = pendingSubscriptions.get(channel);
      if (inFlight) {
        await inFlight;
      }
    }
  }

  return unsubscribe;
}

export async function resetTrackingPubSub(): Promise<void> {
  const activeChannels = Array.from(channelListeners.keys());
  channelListeners.clear();
  pendingSubscriptions.clear();

  const subscriber = attachedSubscriber;
  attachedSubscriber = null;

  if (subscriber) {
    if (typeof subscriber.off === 'function') {
      subscriber.off('message', handleRedisMessage);
    }
    if (activeChannels.length > 0 && subscriber.status === 'ready') {
      await subscriber.unsubscribe(...activeChannels).catch(() => undefined);
    }
  }
}
