import type { NearbyOnlineRider } from '../riders/riders.geo.js';
import { haversineDistanceKm, type GeoPoint } from '../tracking/eta.js';

export const BATCH_MAX_PICKUP_DISTANCE_KM = 1.5;
export const BATCH_MAX_DROPOFF_DISTANCE_KM = 3.5;
export const BATCH_PREFERENCE_MARGIN_KM = 1.0;

export interface RiderBatchCandidateRow {
  id: string;
  active_orders: number;
  capacity: number;
  existing_order_id?: string | null;
  existing_order_status?: string | null;
  existing_pickup_lat?: number | string | null;
  existing_pickup_lng?: number | string | null;
  existing_dropoff_lat?: number | string | null;
  existing_dropoff_lng?: number | string | null;
}

export interface ScoredBatchCandidate {
  riderId: string;
  distanceKm: number;
  scoreKm: number;
  detourPenaltyKm: number;
  batched: boolean;
  pairedOrderId: string | null;
}

export interface SelectBestDispatchCandidateInput {
  candidates: readonly NearbyOnlineRider[];
  riderRows: readonly RiderBatchCandidateRow[];
  newPickup: GeoPoint;
  newDropoff: GeoPoint;
  surgeMultiplier: number;
}

export function selectBestDispatchCandidate(
  input: SelectBestDispatchCandidateInput,
): ScoredBatchCandidate | null {
  const riderMap = new Map<string, RiderBatchCandidateRow>();
  for (const row of input.riderRows) {
    riderMap.set(row.id, row);
  }

  let bestIdle: ScoredBatchCandidate | null = null;
  let bestBatched: ScoredBatchCandidate | null = null;

  for (const candidate of input.candidates) {
    const row = riderMap.get(candidate.riderId);
    if (!row) {
      continue;
    }

    const activeOrders = Number(row.active_orders);
    const capacity = Number(row.capacity);

    // Strict safety invariant: never offer to riders at or above capacity.
    if (activeOrders >= capacity) {
      continue;
    }

    if (activeOrders === 0) {
      const scored: ScoredBatchCandidate = {
        riderId: candidate.riderId,
        distanceKm: candidate.distanceKm,
        scoreKm: candidate.distanceKm,
        detourPenaltyKm: 0,
        batched: false,
        pairedOrderId: null,
      };
      if (!bestIdle || scored.scoreKm < bestIdle.scoreKm) {
        bestIdle = scored;
      }
      continue;
    }

    // 2-order route batching eligibility: exactly 1 active order, capacity >= 2,
    // and existing order must still be READY with closely aligned pickup and dropoff.
    if (
      activeOrders === 1 &&
      capacity >= 2 &&
      row.existing_order_id &&
      row.existing_order_status === 'READY' &&
      row.existing_pickup_lat !== null &&
      row.existing_pickup_lat !== undefined &&
      row.existing_pickup_lng !== null &&
      row.existing_pickup_lng !== undefined &&
      row.existing_dropoff_lat !== null &&
      row.existing_dropoff_lat !== undefined &&
      row.existing_dropoff_lng !== null &&
      row.existing_dropoff_lng !== undefined
    ) {
      const existingPickup: GeoPoint = {
        lat: Number(row.existing_pickup_lat),
        lng: Number(row.existing_pickup_lng),
      };
      const existingDropoff: GeoPoint = {
        lat: Number(row.existing_dropoff_lat),
        lng: Number(row.existing_dropoff_lng),
      };

      const pickupDeltaKm = haversineDistanceKm(existingPickup, input.newPickup);
      const dropoffDeltaKm = haversineDistanceKm(existingDropoff, input.newDropoff);

      if (
        pickupDeltaKm <= BATCH_MAX_PICKUP_DISTANCE_KM &&
        dropoffDeltaKm <= BATCH_MAX_DROPOFF_DISTANCE_KM
      ) {
        const detourPenaltyKm = pickupDeltaKm + 0.5 * dropoffDeltaKm;
        const scored: ScoredBatchCandidate = {
          riderId: candidate.riderId,
          distanceKm: candidate.distanceKm,
          scoreKm: candidate.distanceKm + detourPenaltyKm,
          detourPenaltyKm,
          batched: true,
          pairedOrderId: row.existing_order_id,
        };
        if (!bestBatched || scored.scoreKm < bestBatched.scoreKm) {
          bestBatched = scored;
        }
      }
    }
  }

  if (bestBatched && bestIdle) {
    // During high/critical surge, prioritize riders with spare batch capacity immediately.
    if (input.surgeMultiplier >= 1.5) {
      return bestBatched;
    }
    if (bestBatched.scoreKm <= bestIdle.scoreKm + BATCH_PREFERENCE_MARGIN_KM) {
      return bestBatched;
    }
    return bestIdle;
  }

  return bestBatched ?? bestIdle;
}
