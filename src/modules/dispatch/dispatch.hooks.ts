/**
 * Dispatch hook invoked after an order transitions to READY and commits.
 * Day 3 wires BullMQ dispatch queue enqueueing into this hook without
 * modifying order state machine logic.
 */
export async function onOrderReady(_orderId: string): Promise<void> {
  // No-op until BullMQ dispatch integration is wired in.
}
