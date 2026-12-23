import { env } from '../../config/env.js';
import { enqueueDispatchOrder } from './dispatch.queue.js';

/**
 * Dispatch hook invoked after an order transitions to READY and commits.
 * Enqueues an async BullMQ job so dispatch never blocks the HTTP request handler.
 */
export async function onOrderReady(orderId: string): Promise<void> {
  if (!env.REDIS_URL) {
    return;
  }

  await enqueueDispatchOrder(orderId, 1);
}
