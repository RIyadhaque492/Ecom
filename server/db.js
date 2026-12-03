'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(path.dirname(config.dbFile), { recursive: true });
const db = new DatabaseSync(config.dbFile);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, collection TEXT, price INTEGER NOT NULL, sale_price INTEGER,
  image TEXT, url TEXT, stock INTEGER NOT NULL DEFAULT 100, active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS carts (id TEXT PRIMARY KEY, coupon_code TEXT, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cart_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, cart_id TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id), size TEXT NOT NULL, color TEXT NOT NULL DEFAULT '', qty INTEGER NOT NULL,
  UNIQUE (cart_id, product_id, size, color)
);

CREATE TABLE IF NOT EXISTS coupons (
  code TEXT PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('percent','fixed','freeship')), value INTEGER NOT NULL DEFAULT 0,
  min_subtotal INTEGER NOT NULL DEFAULT 0, max_discount INTEGER, usage_limit INTEGER, used_count INTEGER NOT NULL DEFAULT 0,
  starts_at INTEGER, expires_at INTEGER, active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_no TEXT UNIQUE NOT NULL, access_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Pending', customer_name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT,
  district TEXT NOT NULL, address TEXT NOT NULL, note TEXT, internal_note TEXT,
  subtotal INTEGER NOT NULL, shipping INTEGER NOT NULL, discount INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL,
  coupon_code TEXT, payment_method TEXT NOT NULL, payment_status TEXT NOT NULL DEFAULT 'unpaid',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(phone);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL, name TEXT NOT NULL, image TEXT, size TEXT NOT NULL, color TEXT NOT NULL DEFAULT '',
  unit_price INTEGER NOT NULL, qty INTEGER NOT NULL, line_total INTEGER NOT NULL
);

-- kind: 'charge' (money in) | 'refund' (money out).
-- status: pending (COD due / card not finished) | verifying (wallet TrxID waiting for admin) | paid | failed | rejected | refunded
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'charge', method TEXT NOT NULL, provider TEXT, amount INTEGER NOT NULL, status TEXT NOT NULL,
  trx_id TEXT, gateway_tran_id TEXT UNIQUE, gateway_ref TEXT, note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
-- A wallet transaction ID can only back ONE live payment (stops the same bKash TrxID being reused on many orders).
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_trx ON payments(method, trx_id)
  WHERE trx_id IS NOT NULL AND status NOT IN ('rejected','failed');

CREATE TABLE IF NOT EXISTS couriers (
  code TEXT PRIMARY KEY, name TEXT NOT NULL, tracking_url TEXT, active INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS shipments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER UNIQUE NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  courier_code TEXT NOT NULL REFERENCES couriers(code), consignment_id TEXT, rider_name TEXT, rider_phone TEXT,
  eta TEXT, weight_kg REAL, cod_amount INTEGER NOT NULL DEFAULT 0, sub_status TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shipments_consignment ON shipments(consignment_id);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT, title TEXT NOT NULL, detail TEXT, location TEXT, actor TEXT, is_public INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_order ON order_events(order_id, created_at);
`);

const now = () => Date.now();

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
}

/* ---- single source of truth for products + districts: the storefront's own products-data.js ---- */
function loadCatalog() {
  const src = fs.readFileSync(path.join(config.publicDir, 'assets', 'js', 'products-data.js'), 'utf8');
  const ctx = { window: {} };
  vm.runInNewContext(src, ctx, { timeout: 1000 });
  return ctx.window.VELORA;
}
const catalog = loadCatalog();

function seed() {
  const insP = db.prepare('INSERT OR IGNORE INTO products (id,name,collection,price,sale_price,image,url,stock) VALUES (?,?,?,?,?,?,?,?)');
  for (const p of catalog.products) insP.run(p.id, p.name, p.col, p.price, p.sale || null, p.img, p.url, 100);

  const insS = db.prepare('INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)');
  const d = config.defaults;
  for (const [k, v] of Object.entries({
    ship_dhaka: catalog.shipDhaka ?? d.ship_dhaka, ship_other: catalog.shipOut ?? d.ship_other, free_over: catalog.freeOver ?? d.free_over,
    bkash_number: d.bkash_number, nagad_number: d.nagad_number, unpaid_card_expiry_min: d.unpaid_card_expiry_min, order_seq: 100000
  })) insS.run(k, String(v));

  const insC = db.prepare('INSERT OR IGNORE INTO couriers (code,name,tracking_url,is_default) VALUES (?,?,?,?)');
  insC.run('pathao', 'Pathao', 'https://merchant.pathao.com/tracking?consignment_id={id}', 1);
  insC.run('steadfast', 'Steadfast', 'https://steadfast.com.bd/t/{id}', 0);
  insC.run('redx', 'RedX', 'https://redx.com.bd/track-parcel/?trackingId={id}', 0);
  insC.run('paperfly', 'Paperfly', null, 0);
  insC.run('ecourier', 'eCourier', null, 0);

  const insK = db.prepare('INSERT OR IGNORE INTO coupons (code,type,value,min_subtotal,max_discount,usage_limit) VALUES (?,?,?,?,?,?)');
  insK.run('WELCOME10', 'percent', 10, 1500, 500, 500);
  insK.run('EID200', 'fixed', 200, 2500, null, 300);
  insK.run('FREESHIP', 'freeship', 0, 1000, null, null);
}
seed();

/* ---- settings helpers ---- */
const getSettingStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setSettingStmt = db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
const getSetting = (k, fallback = '') => { const r = getSettingStmt.get(k); return r ? r.value : fallback; };
const getNum = (k) => Number(getSetting(k, '0')) || 0;
const setSetting = (k, v) => setSettingStmt.run(k, String(v));

module.exports = { db, tx, now, catalog, getSetting, getNum, setSetting };
