import crypto from 'node:crypto';

const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:4000').replace(/\/+$/, '');
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const SIM_ORDERS = Math.max(1, Number(process.env.SIM_ORDERS ?? 200));
const SIM_RIDERS = Math.max(1, Number(process.env.SIM_RIDERS ?? 100));
const SIM_RESTAURANTS = Math.max(1, Number(process.env.SIM_RESTAURANTS ?? 20));
const SIM_CUSTOMERS = Math.max(1, Number(process.env.SIM_CUSTOMERS ?? 50));
const SIM_DURATION_SEC = Math.max(5, Number(process.env.SIM_DURATION_SEC ?? 90));

const CENTER = { lat: 28.627, lng: 77.365 };

interface RiderActor {
  id: string;
  token: string;
  capacity: number;
  lat: number;
  lng: number;
  activeOrders: Set<string>;
}

interface SimpleActor {
  id: string;
  token: string;
}

interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: SimpleActor[];
  customers: SimpleActor[];
}

interface OrderState {
  id: string;
  customer: SimpleActor;
  restaurant: SimpleActor;
  riderId: string | null;
  status: string;
  pickupLat: number;
  pickupLng: number;
  dropoffLat: number;
  dropoffLng: number;
}

interface Stats {
  ordersCreated: number;
  idempotentRetriesPassed: number;
  idempotentRetriesFailed: number;
  paymentsSucceeded: number;
  ordersReady: number;
  offersSeen: number;
  offersAccepted: number;
  offersSkippedForCascade: number;
  raceAcceptAttempts: number;
  raceAcceptWins: number;
  raceAcceptConflicts: number;
  ordersPickedUp: number;
  ordersDelivered: number;
  riderPingsSent: number;
  riderPingsFailed: number;
  sseEventsReceived: number;
  sseEtaUpdates: number;
  supportCallsSucceeded: number;
  supportCallsFailed: number;
  doubleAssignments: number;
  capacityViolations: number;
  errors: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signWebhookHeader(rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${ts}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function apiJson<T>(
  path: string,
  options: RequestInit = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers ?? {}),
    },
  });
  const text = await res.text();
  const body = (text ? JSON.parse(text) : {}) as T;
  return { status: res.status, body };
}

function moveToward(
  current: { lat: number; lng: number },
  target: { lat: number; lng: number },
  stepFraction = 0.25,
): { lat: number; lng: number } {
  return {
    lat: Number((current.lat + (target.lat - current.lat) * stepFraction).toFixed(6)),
    lng: Number((current.lng + (target.lng - current.lng) * stepFraction).toFixed(6)),
  };
}

async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
}

async function listenSse(
  orderId: string,
  token: string,
  signal: AbortSignal,
  stats: Stats,
): Promise<void> {
  try {
    const res = await fetch(
      `${BASE_URL}/api/orders/${orderId}/track?token=${encodeURIComponent(token)}`,
      { signal },
    );
    if (!res.ok || !res.body) {
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';

      for (const part of parts) {
        if (!part.startsWith('data: ')) continue;
        stats.sseEventsReceived += 1;
        try {
          const parsed = JSON.parse(part.slice(6)) as { eta?: { eta_minutes?: number } };
          if (typeof parsed.eta?.eta_minutes === 'number') {
            stats.sseEtaUpdates += 1;
          }
        } catch {
          // Ignore malformed frame in counter
        }
      }
    }
  } catch {
    // Expected when AbortController cancels SSE listeners on shutdown.
  }
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const stats: Stats = {
    ordersCreated: 0,
    idempotentRetriesPassed: 0,
    idempotentRetriesFailed: 0,
    paymentsSucceeded: 0,
    ordersReady: 0,
    offersSeen: 0,
    offersAccepted: 0,
    offersSkippedForCascade: 0,
    raceAcceptAttempts: 0,
    raceAcceptWins: 0,
    raceAcceptConflicts: 0,
    ordersPickedUp: 0,
    ordersDelivered: 0,
    riderPingsSent: 0,
    riderPingsFailed: 0,
    sseEventsReceived: 0,
    sseEtaUpdates: 0,
    supportCallsSucceeded: 0,
    supportCallsFailed: 0,
    doubleAssignments: 0,
    capacityViolations: 0,
    errors: 0,
  };

  console.log(
    `[sim] Starting Tomato Live simulation against ${BASE_URL} | orders=${SIM_ORDERS}, riders=${SIM_RIDERS}, restaurants=${SIM_RESTAURANTS}, customers=${SIM_CUSTOMERS}, duration=${SIM_DURATION_SEC}s`,
  );

  // 1. Seed actors via /api/eval/actors
  const actorsRes = await apiJson<EvalActorsResponse>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: SIM_RIDERS,
      restaurants: SIM_RESTAURANTS,
      customers: SIM_CUSTOMERS,
      near: CENTER,
      rider_capacity: 2,
    }),
  });

  if (actorsRes.status !== 201) {
    throw new Error(`POST /api/eval/actors failed with ${actorsRes.status}: ${JSON.stringify(actorsRes.body)}`);
  }

  const riders: RiderActor[] = actorsRes.body.riders.map((r) => ({
    ...r,
    lat: CENTER.lat + (Math.random() - 0.5) * 0.03,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.03,
    activeOrders: new Set<string>(),
  }));
  const restaurants = actorsRes.body.restaurants;
  const customers = actorsRes.body.customers;

  const orders = new Map<string, OrderState>();
  const riderById = new Map(riders.map((r) => [r.id, r]));
  const skippedOffers = new Set<string>();
  const seenOffers = new Set<string>();
  const assignedOrderToRider = new Map<string, string>();
  const sseAbort = new AbortController();
  const sseTasks: Promise<void>[] = [];

  let stopLoops = false;

  const progressTimer = setInterval(() => {
    console.log(
      `[sim] progress: created=${stats.ordersCreated}/${SIM_ORDERS}, delivered=${stats.ordersDelivered}, sseEvents=${stats.sseEventsReceived}`,
    );
  }, 15_000);
  progressTimer.unref?.();

  // 2. Background rider movement loop (every 5s)
  const movementLoop = (async () => {
    while (!stopLoops) {
      await runPool(riders, 20, async (rider) => {
        const firstActiveOrderId = rider.activeOrders.values().next().value as string | undefined;
        const activeOrder = firstActiveOrderId ? orders.get(firstActiveOrderId) : undefined;
        if (activeOrder) {
          const target =
            activeOrder.status === 'READY'
              ? { lat: activeOrder.pickupLat, lng: activeOrder.pickupLng }
              : { lat: activeOrder.dropoffLat, lng: activeOrder.dropoffLng };
          const next = moveToward(rider, target, 0.35);
          rider.lat = next.lat;
          rider.lng = next.lng;
        } else {
          rider.lat = Number((rider.lat + (Math.random() - 0.5) * 0.002).toFixed(6));
          rider.lng = Number((rider.lng + (Math.random() - 0.5) * 0.002).toFixed(6));
        }

        try {
          const res = await fetch(`${BASE_URL}/api/riders/${rider.id}/location`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${rider.token}`,
            },
            body: JSON.stringify({
              lat: rider.lat,
              lng: rider.lng,
              speed_kmh: 24 + Math.random() * 12,
            }),
          });
          if (res.ok) stats.riderPingsSent += 1;
          else stats.riderPingsFailed += 1;
        } catch {
          stats.riderPingsFailed += 1;
        }
      });

      await sleep(5_000);
    }
  })();

  // 6. Rider offer polling & concurrent race acceptance loop
  const acceptLoop = (async () => {
    while (!stopLoops) {
      await runPool(riders, 15, async (rider) => {
        try {
          const res = await apiJson<{
            offers: Array<{ offer_id: string; order_id: string; expires_at: string }>;
          }>(`/api/riders/${rider.id}/offers`, {
            headers: { Authorization: `Bearer ${rider.token}` },
          });
          if (res.status !== 200 || !Array.isArray(res.body.offers)) return;

          for (const offer of res.body.offers) {
            if (!seenOffers.has(offer.offer_id)) {
              seenOffers.add(offer.offer_id);
              stats.offersSeen += 1;

              // Skip ~5% of offers to exercise timeout cascade.
              if (Math.random() < 0.05) {
                skippedOffers.add(offer.offer_id);
                stats.offersSkippedForCascade += 1;
                continue;
              }
            }
            if (skippedOffers.has(offer.offer_id)) continue;

            // Fire duplicate concurrent accepts on ~10% of offers to stress-test races.
            const shouldRace = Math.random() < 0.1;
            const attempts = shouldRace ? 2 : 1;
            if (shouldRace) stats.raceAcceptAttempts += 1;

            const responses = await Promise.all(
              Array.from({ length: attempts }, () =>
                apiJson<{
                  accepted?: boolean;
                  order?: { id: string; rider_id: string | null };
                  rider?: { active_orders: number; capacity: number };
                }>(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${rider.token}` },
                }),
              ),
            );

            let wins = 0;
            let conflicts = 0;
            for (const r of responses) {
              if (r.status === 200 && r.body.accepted) {
                wins += 1;
                stats.offersAccepted += 1;

                const existingRider = assignedOrderToRider.get(offer.order_id);
                if (existingRider && existingRider !== rider.id) {
                  stats.doubleAssignments += 1;
                } else {
                  assignedOrderToRider.set(offer.order_id, rider.id);
                }

                if (r.body.rider && r.body.rider.active_orders > r.body.rider.capacity) {
                  stats.capacityViolations += 1;
                }

                rider.activeOrders.add(offer.order_id);
                const state = orders.get(offer.order_id);
                if (state) {
                  state.riderId = rider.id;
                  // 7. Transition accepted orders READY -> PICKED_UP -> DELIVERED
                  void completeAssignedOrder(state, rider, stats);
                }
              } else if (r.status === 409) {
                conflicts += 1;
              }
            }

            if (shouldRace) {
              if (wins === 1) stats.raceAcceptWins += 1;
              if (wins > 1) stats.doubleAssignments += 1;
              if (conflicts >= 1) stats.raceAcceptConflicts += 1;
            }
          }
        } catch {
          stats.errors += 1;
        }
      });

      await sleep(1_500);
    }
  })();

  // 3, 4, 5. Pace order creation, webhook payment, READY transition, and sample SSE tracking
  const orderDelayMs = Math.max(10, Math.floor((SIM_DURATION_SEC * 1000) / SIM_ORDERS));
  const sampleSseCount = Math.min(10, SIM_ORDERS);

  for (let i = 0; i < SIM_ORDERS; i += 1) {
    const customer = customers[i % customers.length]!;
    const restaurant = restaurants[i % restaurants.length]!;
    const idempotencyKey = `sim-order-${startedAt}-${i}`;
    const payload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Simulation Biryani', quantity: 1, unit_price: 15.5 }],
      dropoff: {
        lat: Number((CENTER.lat + (Math.random() - 0.5) * 0.04).toFixed(6)),
        lng: Number((CENTER.lng + (Math.random() - 0.5) * 0.04).toFixed(6)),
      },
    };

    try {
      const created = await apiJson<{
        id: string;
        pickup_lat: number;
        pickup_lng: number;
        dropoff_lat: number;
        dropoff_lng: number;
      }>('/api/orders', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${customer.token}`,
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(payload),
      });

      if (created.status === 201 && created.body.id) {
        stats.ordersCreated += 1;
        const orderState: OrderState = {
          id: created.body.id,
          customer,
          restaurant,
          riderId: null,
          status: 'PLACED',
          pickupLat: created.body.pickup_lat,
          pickupLng: created.body.pickup_lng,
          dropoffLat: created.body.dropoff_lat,
          dropoffLng: created.body.dropoff_lng,
        };
        orders.set(orderState.id, orderState);

        // Verify 5 intentional idempotent retries return the exact same order.id
        if (i < 5) {
          const retry = await apiJson<{ id: string }>('/api/orders', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${customer.token}`,
              'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify(payload),
          });
          if (retry.status === 201 && retry.body.id === orderState.id) {
            stats.idempotentRetriesPassed += 1;
          } else {
            stats.idempotentRetriesFailed += 1;
          }
        }

        if (i < sampleSseCount) {
          sseTasks.push(listenSse(orderState.id, customer.token, sseAbort.signal, stats));
        }

        // Sign payment webhook & advance PLACED -> ACCEPTED -> READY
        const webhookBody = JSON.stringify({
          id: `sim_evt_${startedAt}_${i}`,
          type: 'payment.succeeded',
          data: { order_id: orderState.id, amount: 15.5 },
        });
        const payRes = await fetch(`${BASE_URL}/api/payments/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Signature': signWebhookHeader(webhookBody),
          },
          body: webhookBody,
        });
        if (payRes.ok) {
          stats.paymentsSucceeded += 1;
          const accRes = await apiJson(`/api/orders/${orderState.id}/status`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${restaurant.token}` },
            body: JSON.stringify({ status: 'ACCEPTED' }),
          });
          if (accRes.status === 200) {
            orderState.status = 'ACCEPTED';
            const readyRes = await apiJson(`/api/orders/${orderState.id}/status`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${restaurant.token}` },
              body: JSON.stringify({ status: 'READY' }),
            });
            if (readyRes.status === 200) {
              orderState.status = 'READY';
              stats.ordersReady += 1;
            }
          }
        }
      } else {
        stats.errors += 1;
      }
    } catch {
      stats.errors += 1;
    }

    if (i < SIM_ORDERS - 1) {
      await sleep(orderDelayMs);
    }
  }

  // Allow remaining offers, pickups, and deliveries a brief drain window.
  await sleep(Math.min(15_000, SIM_DURATION_SEC * 500));

  // Verify grounded AI support on 3 sample orders.
  const sampleOrders = Array.from(orders.values()).slice(0, 3);
  for (const sample of sampleOrders) {
    try {
      const res = await apiJson<{ order_status?: string; grounded?: boolean }>('/api/support/ask', {
        method: 'POST',
        headers: { Authorization: `Bearer ${sample.customer.token}` },
        body: JSON.stringify({ order_id: sample.id, question: 'Where is my order and why is it late?' }),
      });
      if (res.status === 200 && res.body.grounded === true) {
        stats.supportCallsSucceeded += 1;
      } else {
        stats.supportCallsFailed += 1;
      }
    } catch {
      stats.supportCallsFailed += 1;
    }
  }

  stopLoops = true;
  clearInterval(progressTimer);
  sseAbort.abort();
  await Promise.allSettled([movementLoop, acceptLoop, ...sseTasks]);

  // Final check of activeOrders consistency across riders simulated locally.
  for (const rider of riders) {
    if (rider.activeOrders.size > rider.capacity) {
      stats.capacityViolations += 1;
    }
    const rRef = riderById.get(rider.id);
    if (rRef && rRef.activeOrders.size > rRef.capacity) {
      stats.capacityViolations += 1;
    }
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log('\n=== Tomato Live Simulation Summary ===');
  console.log(JSON.stringify({ elapsed_sec: Number(elapsedSec), ...stats }, null, 2));

  const ok = stats.doubleAssignments === 0 && stats.capacityViolations === 0;
  process.exit(ok ? 0 : 1);
}

async function completeAssignedOrder(
  order: OrderState,
  rider: RiderActor,
  stats: Stats,
): Promise<void> {
  try {
    await sleep(500);
    const pickup = await apiJson(`/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    if (pickup.status === 200) {
      order.status = 'PICKED_UP';
      stats.ordersPickedUp += 1;

      await sleep(1_500);
      const delivered = await apiJson(`/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ status: 'DELIVERED' }),
      });
      if (delivered.status === 200) {
        order.status = 'DELIVERED';
        rider.activeOrders.delete(order.id);
        stats.ordersDelivered += 1;
      }
    }
  } catch {
    stats.errors += 1;
  }
}

void main().catch((err: unknown) => {
  console.error('[sim] Fatal error:', err);
  process.exit(1);
});
