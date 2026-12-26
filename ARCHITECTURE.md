# Tomato Live — System Architecture & Deep Dives

This document explains how **Tomato Live** guarantees correctness under concurrent load, scales high-frequency rider telemetry within tight connection budgets, and serves grounded AI support without hallucinations.

---

## System Architecture

```text
                       Clients / Evaluators / Load Simulator
                                        |
                                        v
                     +-------------------------------------+
                     |   Express 5 API  (trust proxy: 1)   |
                     |   Helmet | CORS | Raw Webhook Body  |
                     |   Zod 4 Validation | JWT (HS256)    |
                     |   Redis Fixed-Window Rate Limiter   |
                     +------------------+------------------+
                                        |
          +-----------------------------+-----------------------------+
          |                             |                             |
          v                             v                             v
+-------------------+      +-------------------------+     +--------------------+
| PostgreSQL (pg)   |      | Redis (ioredis)         |     | SSE Gateway        |
| ACID Core         |      | - GEO: riders:geo       |     | GET /orders/:id/   |
| - users           |      | - Heartbeat TTL (60s)   |     |     track          |
| - restaurants     |      | - Live loc hash (300s)  |     | - ?token= & Bearer |
| - riders (CHECK)  |      | - Active orders SET     |     | - 1 shared Pub/Sub |
| - orders          |      | - DB sync throttle(30s) |     |   subscriber       |
| - order_events    |      | - Surge cache (3s)      |     | - 20s heartbeat    |
| - rider_offers    |      | - Rate limit buckets    |     +--------------------+
|   (partial uniq)  |      +------------+------------+                ^
| - idempotency_    |                   |                             |
|   keys            |                   | Pub/Sub: order:<id>         |
| - webhook_events  |                   +-----------------------------+
+---------+---------+                   ^
          ^                             |
          |    +------------------------+------------------------+
          |    |                                                 |
          +----+   BullMQ Dispatch Worker ("tomato-dispatch")    |
               |   - concurrency: 5 (separate Queue/Worker conn) |
               |   - dispatch-order (expanding radii + batching) |
               |   - expire-offer (30s delayed cascade)          |
               +-------------------------------------------------+
                                        |
                                        v
               +-------------------------------------------------+
               | Grounded AI Support (POST /api/support/ask)     |
               | - @google/genai (gemini-3.5-flash-lite)         |
               | - 4 read-only backend tools (forced orderId)    |
               | - Deterministic delay classifier & fallback     |
               +-------------------------------------------------+
```

### Runtime Flow Summary
1. **Order Creation & Payment:** `POST /api/orders` reserves `Idempotency-Key` in Postgres atomically before inserting the order (`PLACED`, `payment_status='PENDING'`). `POST /api/payments/webhook` verifies `HMAC-SHA256` against the exact raw UTF-8 body, deduplicates via `webhook_events.event_id`, and flips `payment_status='PAID'` without skipping restaurant acceptance.
2. **Dispatch Trigger:** `ACCEPTED -> READY` commits first; only post-commit does `onOrderReady(orderId)` enqueue a `dispatch-order` BullMQ job. Dispatch never blocks the HTTP request.
3. **Matching & Expiry:** The worker searches Redis `GEO` in expanding radii (`[5, 10, 20, 50]` km normally; `[10, 20, 50]` km during `HIGH`/`CRITICAL` surge), prunes offline riders lazily, scores idle and eligible 2-order batched riders, creates a `30s` `PENDING` offer, and schedules a delayed `expire-offer` job.
4. **Live Tracking:** Rider pings write to Redis via a single pipeline. Active assigned orders receive recalculated Haversine ETAs over `order:<orderId>` Pub/Sub, multiplexed onto a single shared Redis subscriber connection.

---

## Data Model & Integrity Constraints

Defined idempotently in [schema.sql](./src/db/schema.sql):

| Table | Purpose | Key Constraints & Indexes |
| --- | --- | --- |
| `users` | Accounts for `customer`, `restaurant`, `rider`, `admin` | `id UUID PK`, `email UNIQUE`, `role CHECK IN (...)` |
| `restaurants` | Merchant profiles & pickup coordinates | `user_id FK`, lat/lng range `CHECK`, `idx_restaurants_user_id` |
| `riders` | Courier capacity, active count, last checkpointed coords | `user_id UNIQUE FK`, `CHECK (capacity >= 1)`, `CHECK (active_orders >= 0 AND active_orders <= capacity)`, partial index `WHERE active_orders < capacity` |
| `orders` | Order lifecycle state, payment state, items, coords, timestamps | `status CHECK`, `payment_status CHECK`, `total NUMERIC(10,2) CHECK (>= 0)`, `trg_orders_set_updated_at`, partial index `WHERE status = 'READY' AND rider_id IS NULL` |
| `order_events` | Immutable audit timeline (status transitions + payment + assignment metadata) | `BIGSERIAL PK`, `idx_order_events_order_timeline (order_id, created_at, id)` |
| `rider_offers` | 30s dispatch offers to riders | **Partial unique index** `uq_rider_offers_one_pending_per_order` on `(order_id) WHERE status = 'PENDING'`, unique index `uq_rider_offers_order_rider` on `(order_id, rider_id)`, expiry index `WHERE status = 'PENDING'` |
| `idempotency_keys` | Request deduplication & response replay | `key TEXT PK`, stores `user_id`, `endpoint`, SHA-256 `request_hash`, `status_code`, `response_body` |
| `webhook_events` | Payment webhook deduplication | `event_id TEXT PK`, `event_type`, `payload`, `processed_at` |

### Hard Database Invariants
- **No Over-Capacity Riders:** Even if application code had a bug, `CHECK (active_orders >= 0 AND active_orders <= capacity)` rejects any update that exceeds capacity.
- **At Most One Active Offer per Order:** `uq_rider_offers_one_pending_per_order` prevents parallel workers from issuing competing `PENDING` offers for the same order (`23505` is caught gracefully).
- **No Duplicate Offer to Same Rider:** `uq_rider_offers_order_rider` ensures cascades always advance to untried riders.
- **No Duplicate Webhook Side Effects:** `INSERT INTO webhook_events ... ON CONFLICT (event_id) DO NOTHING RETURNING event_id` blocks concurrent replays at the primary key; rolling back on `404 ORDER_NOT_FOUND` keeps `webhook_events` clean.
- **No Duplicate Order Creation:** `idempotency_keys` reserves the key via `INSERT ... ON CONFLICT (key) DO NOTHING RETURNING key` inside the order creation transaction; concurrent retries block on the PK lock until the winner commits or rolls back, then either replay identically or fail with `409 IDEMPOTENCY_CONFLICT`.

---

## Four Engineering Deep-Dives

### 1. Preventing Double Assignment & Capacity Breaches
Under concurrent requests (`POST /api/riders/:id/offers/:offerId/accept`, `POST /api/orders/:id/status`), race conditions are eliminated with **strict deterministic row-level lock ordering** and database invariants:

1. **Offer Accept (`acceptRiderOffer`):** locks rows in exact order:
   1. `rider_offers WHERE id = $1 AND rider_id = $2 FOR UPDATE`
   2. `orders WHERE id = $1 FOR UPDATE` (verifies `status === 'READY'` and `rider_id === null`)
   3. `riders WHERE id = $1 FOR UPDATE` (verifies `active_orders < capacity`)
2. **Order Delivery / Cancellation (`transitionOrderStatus`):** locks rows in the compatible order:
   1. `orders WHERE id = $1 FOR UPDATE`
   2. `riders WHERE id = $1 FOR UPDATE` (only when decrementing `active_orders = GREATEST(active_orders - 1, 0)`)

Because both paths acquire `orders` before `riders`, circular lock waits (deadlocks) between assignment and delivery/cancellation cannot occur. All state mutations (`rider_offers.status = 'ACCEPTED'`, `orders.rider_id = $2`, `riders.active_orders = active_orders + 1`, and the `order_events` row) execute inside a single transaction.

### 2. Handling Post-Timeout Accepts (`t > 30s`)
A BullMQ delayed job (`expire-offer` at `30_000 ms`) can lag briefly under load. If a rider hits `/accept` at `t = 30.1s`, relying on the background worker alone would let the rider steal an expired offer.

Inside `acceptRiderOffer`:
- Expiry is computed using **PostgreSQL's own clock**, never Node's `Date.now()`:
  ```sql
  SELECT id, order_id, rider_id, status, expires_at, (expires_at <= NOW()) AS is_expired
  FROM rider_offers
  WHERE id = $1 AND rider_id = $2
  FOR UPDATE
  ```
- When `status === 'PENDING' && is_expired === true`, the transaction **updates `status = 'EXPIRED'` and commits** (returning `{ outcome: 'expired', orderId }` instead of throwing inside `withTransaction`, which would roll back the update).
- Post-commit, the service immediately enqueues `enqueueDispatchOrder(orderId, 1, 0, offerId)` to cascade to the next nearest untried rider and throws `409 OFFER_EXPIRED`.
- Each expired-offer cascade passes `cascadeKey = offerId` with `attempt = 1`, producing a unique BullMQ `jobId` (`dispatch-${orderId}-${offerId}-attempt-1`) while preserving the 12-attempt retry cap with 5s backoff.

### 3. Scaling 5-Second Location Pings for 50k Orders/Day
At 50,000 orders/day (~1,000+ active riders during dinner peaks), 5-second GPS pings generate `~200 writes/sec` continuously. Hitting Postgres on every ping would saturate small connection pools immediately (as observed during our initial load test against Supabase Session Pooler's 15-client cap).

Five layered optimizations eliminate hot-path Postgres pressure:
1. **Single-Pipeline Redis Writes (`recordRiderLocation`):** One round-trip runs `GEOADD riders:geo`, `SET rider:online:<id> "1" EX 60`, `HSET rider:loc:<id>`, and `EXPIRE rider:loc:<id> 300`.
2. **60s Heartbeat TTL + Lazy Geo Pruning:** `findNearestOnlineRiders()` runs `GEOSEARCH`, checks `EXISTS rider:online:<id>` for all candidates in **one** pipeline, excludes silent riders, and prunes them via `ZREM riders:geo ...offlineIds`.
3. **30s Postgres Checkpoint Throttle:** `SET rider:db_sync:<id> "1" EX 30 NX` allows at most one `UPDATE riders SET last_lat, last_lng, last_seen_at` per rider every 30 seconds (6× fewer writes; key deleted on DB failure so the next ping retries).
4. **Zero-DB-Query Idle Pings (`rider:active_orders:<id>`):** Accepted orders are added to a Redis set (`SADD` + `EXPIRE 14400`) and removed on `DELIVERED`/`CANCELLED` (`SREM`). In `onRiderLocationUpdated()`, if `SMEMBERS` is empty, the handler returns immediately with **zero** Postgres queries. Non-empty sets query `WHERE id = ANY($1::uuid[]) AND status IN ('READY', 'PICKED_UP')` and lazily `SREM` any stale IDs.
5. **Single-Subscriber Redis Pub/Sub Multiplexer (`tracking.pubsub.ts`):** All SSE clients across all orders share **one** Redis subscriber connection with a single `"message"` listener and an in-memory `Map<channel, Set<listener>>`. Redis `SUBSCRIBE` runs only when the first client joins `order:<id>`, and `UNSUBSCRIBE` runs only when the last client disconnects. This keeps Redis connection count constant even with hundreds of concurrent SSE streams (critical for Redis Cloud's 30-connection tier).

Additional pool hardening: `pg.Pool` runs with `DB_POOL_MAX=10`, TCP keep-alives (`keepAlive: true`, `keepAliveInitialDelayMillis: 10_000`), idle error logging, and per-client active error listeners inside `withTransaction()` that destroy reset sockets via `client.release(true)`. Zone surge snapshots are cached in Redis for `3s` keyed by ~5km grid buckets (`surge:zone:<latBucket>:<lngBucket>:<radiusKm>`).

### 4. Grounded AI Support & Prompt-Injection Defense
`POST /api/support/ask` combines `@google/genai` (`gemini-3.5-flash-lite`) tool calling with hard deterministic guardrails:
1. **Authorize First:** Loads order ownership and enforces access (`owning customer`, `owning restaurant`, `assigned rider`, or `admin`) before calling any LLM or returning any data (`403 FORBIDDEN` otherwise).
2. **4 Real Read Tools (`support.tools.ts`):**
   - `get_order_status` (Postgres `orders`)
   - `get_order_timeline` (chronological `order_events`, anchoring current-status duration to actual status transitions rather than payment/assignment audit entries)
   - `get_live_rider_eta` (Redis heartbeat + live location with Postgres fallback + Haversine ETA)
   - `get_dispatch_attempts` (`rider_offers` counts + latest status)
3. **Prompt-Injection Defense:** Tools are declared with an `order_id` schema parameter, **but the server ignores whatever `order_id` the LLM emits** and always serves memoized tool results for the already-authorized request `orderId`. A user cannot trick the model into reading another customer's order.
4. **Deterministic Ops Delay Classifier (`delayClassifier.ts`):** Classifies delays (`PAYMENT_PENDING`, `RESTAURANT_ACCEPTANCE_DELAY`, `RESTAURANT_PREP_DELAY`, `DISPATCH_TIMEOUT_CASCADE`, `NO_RIDER_AVAILABLE`, `RIDER_OFFLINE`, `PICKUP_WAIT_DELAY`, `DELIVERY_TRANSIT_DELAY`, `ON_TIME`, `DELIVERED`, `CANCELLED`) strictly from real timestamps, offer counts, and rider heartbeats.
5. **Zero-Hallucination Guardrail & Fallback:** Top-level structured fields (`order_status`, `payment_status`, `rider_id`, `eta`, `delay_classification`) always come directly from backend tools. If `GEMINI_API_KEY` is blank, the model times out (>12s) or throws, or the model replies without calling `get_order_status`, the service returns a deterministic grounded answer (`mode: 'deterministic_fallback'`).

---

## Trade-offs & 10x Scale Evolution (500k Orders/Day)

| Area | Current Design | Trade-off | Evolution at 10x Scale |
| --- | --- | --- | --- |
| **Deployment Topology** | API server and BullMQ worker run in one Node process | Simpler single-container Render deploy and lower infra cost | Split API pods (horizontally autoscaled behind LB) and dedicated Worker pods with independent concurrency & CPU budgets |
| **Rate Limiting** | Redis fixed-window (`INCR` + `PEXPIRE`) with memory fallback | Minimal round-trips and easy to reason about; slight burst allowance at window boundaries | Replace with an atomic Redis Lua sliding-window or token-bucket script to eliminate boundary bursts |
| **ETA & Batching Distance** | Pure Haversine great-circle distance with urban speed clamping (`8..60` km/h, default `24`) and status buffers | Zero external latency/cost; ignores traffic, one-ways, and rivers | Integrate self-hosted OSRM/Valhalla road routing + historical corridor ETA calibration; cache matrix tiles in Redis |
| **Geospatial & DB Scaling** | Redis `GEO` hot path + single PostgreSQL primary (Transaction Pooler `6543`) + in-app Haversine zone surge filter | Keeps schema portable without requiring PostGIS extensions | Enable PostGIS/R-tree indexes (or pre-aggregated H3 hex demand counters in Redis) for surge queries; route read-heavy analytics/support queries to read replicas and partition `order_events` & `rider_offers` monthly |
| **SSE Fan-Out** | Single shared Redis subscriber per Node instance | Zero per-client Redis connections; works well across multiple pods when paired with Redis Pub/Sub | Move to Redis Streams / NATS JetStream if missed-event replay on brief reconnects (`Last-Event-ID`) is required |
