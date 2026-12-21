-- Tomato Live PostgreSQL Schema
-- Idempotent migration script: safe to run repeatedly against an existing database.
-- Uses gen_random_uuid() (built into PostgreSQL 13+).

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180)
);

CREATE INDEX IF NOT EXISTS idx_restaurants_user_id
  ON restaurants (user_id);

CREATE TABLE IF NOT EXISTS riders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  capacity INT NOT NULL DEFAULT 2 CHECK (capacity >= 1),
  active_orders INT NOT NULL DEFAULT 0 CHECK (active_orders >= 0 AND active_orders <= capacity),
  last_lat DOUBLE PRECISION CHECK (last_lat IS NULL OR (last_lat BETWEEN -90 AND 90)),
  last_lng DOUBLE PRECISION CHECK (last_lng IS NULL OR (last_lng BETWEEN -180 AND 180)),
  last_seen_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_riders_available
  ON riders (last_seen_at DESC)
  WHERE active_orders < capacity;

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES users(id),
  restaurant_id UUID NOT NULL REFERENCES restaurants(id),
  rider_id UUID NULL REFERENCES riders(id),
  status TEXT NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING', 'PAID', 'FAILED')),
  total NUMERIC(10, 2) NOT NULL CHECK (total >= 0),
  items JSONB NOT NULL,
  pickup_lat DOUBLE PRECISION NOT NULL CHECK (pickup_lat BETWEEN -90 AND 90),
  pickup_lng DOUBLE PRECISION NOT NULL CHECK (pickup_lng BETWEEN -180 AND 180),
  dropoff_lat DOUBLE PRECISION NOT NULL CHECK (dropoff_lat BETWEEN -90 AND 90),
  dropoff_lng DOUBLE PRECISION NOT NULL CHECK (dropoff_lng BETWEEN -180 AND 180),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ready_at TIMESTAMPTZ NULL,
  accepted_at TIMESTAMPTZ NULL,
  picked_up_at TIMESTAMPTZ NULL,
  delivered_at TIMESTAMPTZ NULL
);

DROP TRIGGER IF EXISTS trg_orders_set_updated_at ON orders;
CREATE TRIGGER trg_orders_set_updated_at
  BEFORE UPDATE ON orders
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE INDEX IF NOT EXISTS idx_orders_customer_created
  ON orders (customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_restaurant_status
  ON orders (restaurant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_rider_status
  ON orders (rider_id, status)
  WHERE rider_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_unassigned_ready
  ON orders (ready_at ASC)
  WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE IF NOT EXISTS order_events (
  id BIGSERIAL PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status TEXT NULL,
  to_status TEXT NOT NULL,
  actor_id UUID NULL,
  actor_role TEXT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_events_order_timeline
  ON order_events (order_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS rider_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'CANCELLED')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- At most one PENDING offer per order at any time.
CREATE UNIQUE INDEX IF NOT EXISTS uq_rider_offers_one_pending_per_order
  ON rider_offers (order_id)
  WHERE status = 'PENDING';

-- Prevent offering the same order to the same rider more than once.
CREATE UNIQUE INDEX IF NOT EXISTS uq_rider_offers_order_rider
  ON rider_offers (order_id, rider_id);

CREATE INDEX IF NOT EXISTS idx_rider_offers_rider_status
  ON rider_offers (rider_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_rider_offers_pending_expires
  ON rider_offers (expires_at ASC)
  WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  user_id UUID NULL,
  endpoint TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INT NOT NULL,
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_idempotency_keys_created_at
  ON idempotency_keys (created_at);

CREATE INDEX IF NOT EXISTS idx_idempotency_keys_user_endpoint
  ON idempotency_keys (user_id, endpoint);

CREATE TABLE IF NOT EXISTS webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_type_processed
  ON webhook_events (event_type, processed_at DESC);
