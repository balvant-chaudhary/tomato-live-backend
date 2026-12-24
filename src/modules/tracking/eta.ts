import type { OrderStatus } from '../orders/orders.schemas.js';

const EARTH_RADIUS_KM = 6371;
const DEFAULT_SPEED_KMH = 24;
const MIN_URBAN_SPEED_KMH = 8;
const MAX_URBAN_SPEED_KMH = 60;
const PLACED_OR_ACCEPTED_BUFFER_MINUTES = 15;
const READY_ASSIGNED_BUFFER_MINUTES = 3;
const READY_UNASSIGNED_BUFFER_MINUTES = 8;

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface CalculateOrderEtaInput {
  status: OrderStatus;
  pickup: GeoPoint;
  dropoff: GeoPoint;
  riderLocation?: GeoPoint | null;
  speedKmh?: number;
  nowMs?: number;
}

export interface OrderEta {
  distance_km: number;
  eta_minutes: number;
  estimated_arrival_iso: string | null;
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function roundTwoDecimals(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function haversineDistanceKm(a: GeoPoint, b: GeoPoint): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLng = Math.sin(dLng / 2);
  const h =
    sinHalfLat * sinHalfLat +
    Math.cos(lat1) * Math.cos(lat2) * sinHalfLng * sinHalfLng;
  const clamped = Math.min(1, Math.max(0, h));
  const centralAngle = 2 * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped));

  return EARTH_RADIUS_KM * centralAngle;
}

export function calculateOrderEta(input: CalculateOrderEtaInput): OrderEta {
  if (input.status === 'DELIVERED' || input.status === 'CANCELLED') {
    return {
      distance_km: 0,
      eta_minutes: 0,
      estimated_arrival_iso: null,
    };
  }

  const effectiveSpeedKmh =
    typeof input.speedKmh === 'number' &&
    Number.isFinite(input.speedKmh) &&
    input.speedKmh >= MIN_URBAN_SPEED_KMH &&
    input.speedKmh <= MAX_URBAN_SPEED_KMH
      ? input.speedKmh
      : DEFAULT_SPEED_KMH;

  let distanceKm: number;
  let bufferMinutes: number;

  if (input.status === 'PICKED_UP') {
    distanceKm = haversineDistanceKm(input.riderLocation ?? input.pickup, input.dropoff);
    bufferMinutes = 0;
  } else if (input.status === 'READY') {
    if (input.riderLocation) {
      distanceKm =
        haversineDistanceKm(input.riderLocation, input.pickup) +
        haversineDistanceKm(input.pickup, input.dropoff);
      bufferMinutes = READY_ASSIGNED_BUFFER_MINUTES;
    } else {
      distanceKm = haversineDistanceKm(input.pickup, input.dropoff);
      bufferMinutes = READY_UNASSIGNED_BUFFER_MINUTES;
    }
  } else {
    // PLACED or ACCEPTED
    distanceKm = haversineDistanceKm(input.pickup, input.dropoff);
    bufferMinutes = PLACED_OR_ACCEPTED_BUFFER_MINUTES;
  }

  const travelMinutes = (distanceKm / effectiveSpeedKmh) * 60;
  const etaMinutes = Math.max(1, Math.ceil(travelMinutes + bufferMinutes));
  const nowMs = input.nowMs ?? Date.now();

  return {
    distance_km: roundTwoDecimals(distanceKm),
    eta_minutes: etaMinutes,
    estimated_arrival_iso: new Date(nowMs + etaMinutes * 60_000).toISOString(),
  };
}
