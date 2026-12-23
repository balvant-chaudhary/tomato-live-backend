export interface RiderLocationEvent {
  lat: number;
  lng: number;
  heading?: number;
  speed_kmh?: number;
  ts: number;
}

/**
 * Tracking hook invoked after a rider location ping is recorded in Redis.
 * Day 4 (M5) wires Redis Pub/Sub SSE broadcasting into this hook without
 * modifying M3 rider route logic.
 */
export async function onRiderLocationUpdated(
  _riderId: string,
  _coords: RiderLocationEvent,
): Promise<void> {
  // No-op until M5 SSE Pub/Sub broadcasting is wired in.
}
