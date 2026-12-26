# Tomato Live — Real-Time Food Delivery Dispatch & Tracking Backend

Production-grade food delivery order lifecycle, geo-aware dispatch, and live tracking backend built with Node.js, Express 5, TypeScript (ESM), PostgreSQL (`pg` raw parameterized SQL), Redis (`ioredis`), BullMQ, Zod 4, and `@google/genai`.
Designed for race-free rider assignment under heavy concurrency, low-latency 5-second GPS ingestion without hammering Postgres, real-time SSE tracking multiplexed over a single Redis Pub/Sub subscriber, and grounded tool-calling AI support.

- **Live API:** https://tomato-live-backend-u0rj.onrender.com
- **Interactive OpenAPI Docs (Swagger UI):** https://tomato-live-backend-u0rj.onrender.com/docs
- **Health Check:** https://tomato-live-backend-u0rj.onrender.com/health
- **OpenAPI JSON:** https://tomato-live-backend-u0rj.onrender.com/docs.json
- **Repository:** https://github.com/balvant-chaudhary/tomato-live-backend
- **Deep Dive:** [ARCHITECTURE.md](./ARCHITECTURE.md)

---

## Quick Start & Local Setup

### Prerequisites
- Node.js `>= 20`
- PostgreSQL `>= 13` (uses native `gen_random_uuid()`)
- Redis `>= 6.2` (required for `GEOSEARCH`, BullMQ; use `noeviction` eviction policy)

### Install & Run

```bash
npm ci
cp .env.example .env   # Fill in DATABASE_URL, REDIS_URL, and optional GEMINI_API_KEY
npm run db:migrate     # Idempotent PostgreSQL schema migration
npm run dev            # Start API + BullMQ dispatch worker with hot reload
```

### Scripts

| Script | Purpose |
| --- | --- |
| `npm run dev` | Run server + BullMQ worker via `tsx watch src/server.ts` |
| `npm run build` | Compile TypeScript to `dist/` and copy `src/db/schema.sql` |
| `npm start` | Run compiled production build (`node dist/server.js`) |
| `npm run start:prod` | Run `npm run db:migrate && npm start` (Render/Railway boot command; requires `devDependencies` for `tsx`) |
| `npm run typecheck` | Strict `tsc --noEmit` check |
| `npm run lint` | ESLint across the repository |
| `npm test` | Run offline-safe Vitest + Supertest unit/route suite |
| `npm run test:integration` | Run real PostgreSQL + Redis concurrency suite (`tests/concurrency.integration.test.ts`) |
| `npm run simulate` | Run configurable 200–300 order / 100 moving rider load simulator (`scripts/simulate.ts`) |
| `npm run db:migrate` | Apply `src/db/schema.sql` idempotently inside a transaction |

### Environment Variables (`.env.example`)

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `4000` | HTTP server port (binds to `0.0.0.0`) |
| `DB_POOL_MAX` | `10` | Max `pg.Pool` connections per process (`1..50`) |
| `DATABASE_URL` | `""` | PostgreSQL URL; auto-enables `ssl: { rejectUnauthorized: false }` for non-localhost hosts (required in `production`) |
| `REDIS_URL` | `""` | Redis URL (`redis://` or `rediss://`; required in `production`) |
| `JWT_SECRET` | `dev_jwt_secret_change_me` | HS256 signing secret (must be changed in `production`) |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for `POST /api/payments/webhook` (explicitly allowed in `production` for evaluation) |
| `ENABLE_EVAL_HOOKS` | `false` (`true` in `.env.example`) | Gates `POST /api/eval/actors` (`403 EVAL_HOOKS_DISABLED` when false) |
| `DISABLE_RATE_LIMIT` | `false` | Optional bypass for Redis fixed-window rate limiter |
| `GEMINI_API_KEY` | `""` | Optional; if blank or unavailable, `/api/support/ask` falls back deterministically |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Model used by `@google/genai` tool-calling support |

---

## Exact Contract & Evaluator Test Hooks

All examples target the live deployment (`BASE_URL=https://tomato-live-backend-u0rj.onrender.com`).

Unified error format across all routes:

```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable description",
    "details": []
  }
}
```

### 1. Bulk Eval Seeding & Auth

Seed riders, restaurants, and customers (requires `ENABLE_EVAL_HOOKS=true`), returning ready-to-use JWTs whose `actorId` matches `riders.id`, `restaurants.id`, or `users.id`:

```bash
curl -s -X POST https://tomato-live-backend-u0rj.onrender.com/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{
    "riders": 10,
    "restaurants": 3,
    "customers": 5,
    "near": { "lat": 28.627, "lng": 77.365 },
    "rider_capacity": 2
  }'
```

Response (`201 Created`):

```json
{
  "riders": [{ "id": "<rider_uuid>", "token": "<jwt>", "capacity": 2 }],
  "restaurants": [{ "id": "<restaurant_uuid>", "token": "<jwt>" }],
  "customers": [{ "id": "<customer_user_uuid>", "token": "<jwt>" }]
}
```

Direct auth routes (for standard users or test logins):

```bash
# Register (customer | restaurant | rider | admin; lat/lng required for restaurant)
curl -s -X POST https://tomato-live-backend-u0rj.onrender.com/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "email": "customer@example.com",
    "password": "password123",
    "name": "Priya",
    "role": "customer"
  }'

# Login
curl -s -X POST https://tomato-live-backend-u0rj.onrender.com/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{
    "email": "customer@example.com",
    "password": "password123"
  }'

# Current authenticated user claims ({ id, role, actorId, email? })
curl -s https://tomato-live-backend-u0rj.onrender.com/api/auth/me \
  -H "Authorization: Bearer $CUSTOMER_TOKEN"
```

### 2. Orders (Idempotent Creation & Role-Gated State Machine)

```bash
# Create order (idempotent when Idempotency-Key is supplied; returns numeric `total`)
curl -s -X POST https://tomato-live-backend-u0rj.onrender.com/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-order-001" \
  -d '{
    "restaurant_id": "'"$RESTAURANT_ID"'",
    "items": [{ "name": "Hyderabadi Biryani", "quantity": 1, "unit_price": 249.5 }],
    "dropoff": { "lat": 28.64, "lng": 77.38 }
  }'

# Fetch order + ordered event timeline
curl -s "https://tomato-live-backend-u0rj.onrender.com/api/orders/$ORDER_ID" \
  -H "Authorization: Bearer $CUSTOMER_TOKEN"

# Transition order status (PLACED -> ACCEPTED requires payment_status=PAID; ACCEPTED -> READY triggers BullMQ dispatch)
curl -s -X POST "https://tomato-live-backend-u0rj.onrender.com/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RESTAURANT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "status": "ACCEPTED" }'
```

### 3. Signed Payment Webhook (HMAC-SHA256 + 300s Replay Protection)

Header format: `X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>` computed over `"${t}.${rawBodyUtf8}"` with `WEBHOOK_SECRET` (`whsec_aiopen_r2_test`).

```bash
BODY='{"id":"evt_demo_001","type":"payment.succeeded","data":{"order_id":"'"$ORDER_ID"'","amount":249.5}}'
TS=$(date +%s)
SIG=$(node -e "const c=require('crypto'); process.stdout.write(c.createHmac('sha256','whsec_aiopen_r2_test').update('${TS}.'+process.argv[1],'utf8').digest('hex'))" "$BODY")

curl -s -X POST https://tomato-live-backend-u0rj.onrender.com/api/payments/webhook \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=${TS},v1=${SIG}" \
  --data-raw "$BODY"
```

### 4. Rider GPS Ping, Pending Offers & Atomic Offer Accept

```bash
# Ingest 5s rider GPS ping (refreshes 60s online TTL; throttles DB write to 30s)
curl -s -X POST "https://tomato-live-backend-u0rj.onrender.com/api/riders/$RIDER_ID/location" \
  -H "Authorization: Bearer $RIDER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "lat": 28.628, "lng": 77.366, "heading": 90, "speed_kmh": 28 }'

# List active non-expired pending offers for a rider
curl -s "https://tomato-live-backend-u0rj.onrender.com/api/riders/$RIDER_ID/offers" \
  -H "Authorization: Bearer $RIDER_TOKEN"

# Atomically accept an offer (locks rider_offers -> orders -> riders; enforces Postgres NOW() <= expires_at)
curl -s -X POST "https://tomato-live-backend-u0rj.onrender.com/api/riders/$RIDER_ID/offers/$OFFER_ID/accept" \
  -H "Authorization: Bearer $RIDER_TOKEN"
```

### 5. Real-Time SSE Order Tracking

Supports both `Authorization: Bearer <jwt>` and `?token=<jwt>` (for browser `EventSource`). Emits unnamed `data: <json>\n\n` frames and a `: ping\n\n` heartbeat every 20 seconds.

```bash
curl -N "https://tomato-live-backend-u0rj.onrender.com/api/orders/$ORDER_ID/track?token=$CUSTOMER_TOKEN"
```

Sample frame:

```text
data: {"event":"snapshot","order_id":"...","status":"PICKED_UP","payment_status":"PAID","rider_id":"...","rider_location":{"lat":28.632,"lng":77.371,"ts":1766728800000,"speed_kmh":28},"pickup":{"lat":28.627,"lng":77.365},"dropoff":{"lat":28.64,"lng":77.38},"eta":{"distance_km":1.24,"eta_minutes":3,"estimated_arrival_iso":"2026-12-26T06:03:00.000Z"},"timestamp":"2026-12-26T06:00:00.000Z"}
```

### 6. Grounded AI Support & Delay Classification

```bash
curl -s -X POST https://tomato-live-backend-u0rj.onrender.com/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "order_id": "'"$ORDER_ID"'",
    "question": "Where is my order and why is it late?"
  }'
```

### 7. Zone Surge Query (Bonus)

```bash
curl -s "https://tomato-live-backend-u0rj.onrender.com/api/dispatch/surge?lat=28.627&lng=77.365" \
  -H "Authorization: Bearer $CUSTOMER_TOKEN"
```

---

## Feature Status Checklist

| Item | Description | Status | Source |
| --- | --- | --- | --- |
| **M1** | Auth, RBAC, Zod 4 validation, OpenAPI (`/docs`, `/docs.json`), `POST /api/eval/actors` | Done | `src/modules/auth/`, `src/modules/eval/`, `src/openapi.ts` |
| **M2** | Order state machine (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED / CANCELLED`) & race-safe `Idempotency-Key` | Done | `src/modules/orders/` |
| **M3** | High-frequency rider GPS ingestion, Redis `GEOADD`/`GEOSEARCH`, 60s heartbeat TTL + lazy `ZREM`, 30s DB checkpoint throttle | Done | `src/modules/riders/riders.geo.ts`, `src/modules/riders/riders.routes.ts` |
| **M4** | BullMQ `"tomato-dispatch"` worker (30s offer timeout + cascade), atomic accept (`FOR UPDATE` lock order `rider_offers -> orders -> riders`), post-timeout `409 OFFER_EXPIRED` | Done | `src/modules/dispatch/dispatch.queue.ts`, `src/modules/dispatch/dispatch.service.ts` |
| **M5** | SSE tracking (`GET /api/orders/:id/track`) with single-subscriber Redis Pub/Sub multiplexing & dynamic Haversine ETA | Done | `src/modules/tracking/` |
| **M6** | Raw-body HMAC-SHA256 payment webhook with 300s replay guard & `webhook_events` deduplication | Done | `src/modules/payments/` |
| **M7** | Grounded `@google/genai` (`gemini-3.5-flash-lite`) tool calling, prompt-injection-safe `orderId` override, deterministic ops delay classifier & fallback | Done | `src/modules/support/` |
| **G1** | Concurrency race tests (unit mutex simulation + real Postgres/Redis integration suite) | Done | `tests/concurrency.test.ts`, `tests/concurrency.integration.test.ts` |
| **G2** | 200–300 order / 100 moving rider end-to-end load simulator | Done | `scripts/simulate.ts` |
| **Bonus 1** | Fixed-window Redis rate limiting (`INCR` + `PEXPIRE`, in-memory fallback, `X-RateLimit-*` headers) | Done | `src/middleware/rateLimit.ts` |
| **Bonus 2** | Surge-aware dispatch (`NORMAL 1.0`, `MODERATE 1.25`, `HIGH 1.5`, `CRITICAL 2.0`, 3s Redis zone cache, `GET /api/dispatch/surge`) | Done | `src/modules/dispatch/dispatch.surge.ts`, `src/modules/dispatch/dispatch.routes.ts` |
| **Bonus 3** | 2-order route batching (`READY` orders within `1.5 km` pickup / `3.5 km` dropoff, capacity-safe scoring) | Done | `src/modules/dispatch/dispatch.batching.ts` |

---

## Verified Load Simulator & Concurrency Benchmarks

### 200-Order / 100-Rider End-to-End Load Run (`npm run simulate`)
- **Orders:** `200 / 200` created, paid via signed webhook, marked `READY`, picked up, and delivered
- **Rider GPS Pings:** `8,200 / 8,200` succeeded (`0` failed)
- **Idempotency Checks:** `5 / 5` duplicate `Idempotency-Key` retries returned the identical `order.id`
- **Dispatch & Cascades:** `212` offers seen (`12` intentionally skipped and cleanly cascaded via 30s timeout)
- **Race Stress:** `22` parallel duplicate accept bursts → `22` wins, `22` `409` conflicts
- **Live SSE Tracking:** `64` live SSE events & dynamic ETA updates received
- **Grounded AI Support:** `3 / 3` `/api/support/ask` calls succeeded
- **Invariant Checks:** **`0` double assignments, `0` capacity violations, `0` errors**

### Real Postgres + Redis Concurrency Suite (`npm run test:integration`)
- **`3 / 3` passed:**
  - Concurrent duplicate accept on the same order → strictly `1` winner, `0` double assignments
  - Single rider (`capacity = 2`) racing `3` concurrent accepts across `3` orders → strictly `2` winners, `3rd` rejected with `409 RIDER_AT_CAPACITY`, final `active_orders === 2`
  - Late accept after `expires_at <= NOW()` → rejected with `409 OFFER_EXPIRED` and persisted as `EXPIRED`

### Automated Unit & Route Suite (`npm test`)
- **96 tests passed** across **14 test files** (`1` integration file skipped unless `RUN_INTEGRATION_TESTS=true`).

---

## Honest AI Usage Log

### Where AI (Google Antigravity / Gemini) accelerated work
- Scaffolding the Express 5 + ESM TypeScript project layout, strict `tsconfig.json`, and ESLint/Vitest setup.
- Drafting Zod 4 request/env schemas, Swagger/OpenAPI 3.0.3 documentation (`src/openapi.ts`), and Vitest + Supertest mock suites.

### Where engineering judgment & live debugging drove real fixes
- **PostgreSQL Pool Exhaustion (`EMAXCONNSESSION`):** Live 100-rider / 200-order simulation hit Supabase Session Pooler's 15-client cap (`5432`). Switched to the Transaction Pooler (`6543`), bounded `pg.Pool` (`DB_POOL_MAX=10`), added a 3-second Redis zone surge cache, lowered BullMQ worker concurrency to `5`, and introduced Redis active-order sets (`rider:active_orders:<id>`) so idle rider 5-second pings perform **zero** Postgres queries.
- **Active Socket `ECONNRESET` Crashes:** Enabled TCP keep-alives (`keepAlive: true`, `keepAliveInitialDelayMillis: 10_000`) and attached active `client.on('error', ...)` listeners inside `withTransaction()` with `client.release(true)` for broken sockets so NAT/pooler drops never crash Node.
- **Dispatch Cascade Retry Cap Bug:** Replaced `Date.now()` passed as `attempt` in `processExpireOffer` with a dedicated `cascadeKey` (`dispatch-${orderId}-${cascadeKey}-attempt-${attempt}`) so expired-offer cascades keep the full 12-attempt retry window.
- **Redis Cloud Eviction Policy:** Addressed BullMQ's `volatile-lru` warning by switching Redis Cloud to `noeviction` so delayed expiry jobs are never evicted.
- **Deadlock Prevention & Prompt-Injection Defense:** Enforced deterministic `FOR UPDATE` lock ordering (`rider_offers -> orders -> riders`), isolated real-DB concurrency tests from unit mocks (`tests/concurrency.integration.test.ts`), and ignored any LLM-supplied `order_id` argument inside M7 tool execution so callers can only query their authorized order.
- **Live Gemini Model Availability:** Switched default `GEMINI_MODEL` from `gemini-2.5-flash` to `gemini-3.5-flash-lite` after live API calls returned `404`.

### Where deterministic code was chosen over AI
- Order lifecycle state machine transitions and payment gating (`409 PAYMENT_REQUIRED`).
- Offer expiration checks using PostgreSQL's `NOW()` clock (never app-server clocks or LLMs).
- Haversine distance and dynamic ETA computation (`src/modules/tracking/eta.ts`).
- Ops delay classification (`src/modules/support/delayClassifier.ts`) and fallback support responses when Gemini is unconfigured, errors, or skips `get_order_status`.
