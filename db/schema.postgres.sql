-- Velora database schema for PostgreSQL (Neon).
-- Optional: the app creates these tables itself on first start. Safe to run more than once.

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, collection TEXT, price INTEGER NOT NULL, sale_price INTEGER,
  image TEXT, url TEXT, stock INTEGER NOT NULL DEFAULT 100, active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS admins (
  id BIGSERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL, created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, admin_id BIGINT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL, created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS carts (id TEXT PRIMARY KEY, coupon_code TEXT, updated_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS cart_items (
  id BIGSERIAL PRIMARY KEY, cart_id TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id), size TEXT NOT NULL, color TEXT NOT NULL DEFAULT '', qty INTEGER NOT NULL,
  UNIQUE (cart_id, product_id, size, color)
);

CREATE TABLE IF NOT EXISTS coupons (
  code TEXT PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('percent','fixed','freeship')), value INTEGER NOT NULL DEFAULT 0,
  min_subtotal INTEGER NOT NULL DEFAULT 0, max_discount INTEGER, usage_limit INTEGER, used_count INTEGER NOT NULL DEFAULT 0,
  starts_at BIGINT, expires_at BIGINT, active INTEGER NOT NULL DEFAULT 1, created_at BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS orders (
  id BIGSERIAL PRIMARY KEY, order_no TEXT UNIQUE NOT NULL, access_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Pending', customer_name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT,
  district TEXT NOT NULL, address TEXT NOT NULL, note TEXT, internal_note TEXT,
  subtotal INTEGER NOT NULL, shipping INTEGER NOT NULL, discount INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL,
  coupon_code TEXT, payment_method TEXT NOT NULL, payment_status TEXT NOT NULL DEFAULT 'unpaid',
  created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(phone);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);

CREATE TABLE IF NOT EXISTS order_items (
  id BIGSERIAL PRIMARY KEY, order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL, name TEXT NOT NULL, image TEXT, size TEXT NOT NULL, color TEXT NOT NULL DEFAULT '',
  unit_price INTEGER NOT NULL, qty INTEGER NOT NULL, line_total INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);

-- kind: 'charge' (money in) | 'refund' (money out).
-- status: pending (COD due / card not finished) | verifying (wallet TrxID waiting for admin) | paid | failed | rejected | refunded
CREATE TABLE IF NOT EXISTS payments (
  id BIGSERIAL PRIMARY KEY, order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'charge', method TEXT NOT NULL, provider TEXT, amount INTEGER NOT NULL, status TEXT NOT NULL,
  trx_id TEXT, gateway_tran_id TEXT UNIQUE, gateway_ref TEXT, note TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id);
-- A wallet transaction ID can only back ONE live payment (stops the same bKash TrxID being reused on many orders).
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_trx ON payments(method, trx_id)
  WHERE trx_id IS NOT NULL AND status NOT IN ('rejected','failed');

CREATE TABLE IF NOT EXISTS couriers (
  code TEXT PRIMARY KEY, name TEXT NOT NULL, tracking_url TEXT, active INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS shipments (
  id BIGSERIAL PRIMARY KEY, order_id BIGINT UNIQUE NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  courier_code TEXT NOT NULL REFERENCES couriers(code), consignment_id TEXT, rider_name TEXT, rider_phone TEXT,
  eta TEXT, weight_kg DOUBLE PRECISION, cod_amount INTEGER NOT NULL DEFAULT 0, sub_status TEXT,
  created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shipments_consignment ON shipments(consignment_id);

CREATE TABLE IF NOT EXISTS order_events (
  id BIGSERIAL PRIMARY KEY, order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT, title TEXT NOT NULL, detail TEXT, location TEXT, actor TEXT, is_public INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_order ON order_events(order_id, created_at);
