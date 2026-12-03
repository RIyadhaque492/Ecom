'use strict';
/**
 * Data layer. One async API, two engines:
 *   - PostgreSQL (Neon etc.) when DATABASE_URL is set  -> uses the standard `pg` package
 *   - SQLite file otherwise (local dev / single server with a disk)
 * All SQL in the app is written once, with $1,$2 placeholders, and must run on both.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const config = require('./config');

const isPg = !!config.databaseUrl;
const now = () => Date.now();

/* ---------------------------------------------------------------- schema (single source) */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, collection TEXT, price INTEGER NOT NULL, sale_price INTEGER,
  image TEXT, url TEXT, stock INTEGER NOT NULL DEFAULT 100, active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS admins (
  id {{ID}}, email TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL, created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, admin_id BIGINT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL, created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS carts (id TEXT PRIMARY KEY, coupon_code TEXT, updated_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS cart_items (
  id {{ID}}, cart_id TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id), size TEXT NOT NULL, color TEXT NOT NULL DEFAULT '', qty INTEGER NOT NULL,
  UNIQUE (cart_id, product_id, size, color)
);

CREATE TABLE IF NOT EXISTS coupons (
  code TEXT PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('percent','fixed','freeship')), value INTEGER NOT NULL DEFAULT 0,
  min_subtotal INTEGER NOT NULL DEFAULT 0, max_discount INTEGER, usage_limit INTEGER, used_count INTEGER NOT NULL DEFAULT 0,
  starts_at BIGINT, expires_at BIGINT, active INTEGER NOT NULL DEFAULT 1, created_at BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS orders (
  id {{ID}}, order_no TEXT UNIQUE NOT NULL, access_token TEXT NOT NULL,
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
  id {{ID}}, order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL, name TEXT NOT NULL, image TEXT, size TEXT NOT NULL, color TEXT NOT NULL DEFAULT '',
  unit_price INTEGER NOT NULL, qty INTEGER NOT NULL, line_total INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);

-- kind: 'charge' (money in) | 'refund' (money out).
-- status: pending (COD due / card not finished) | verifying (wallet TrxID waiting for admin) | paid | failed | rejected | refunded
CREATE TABLE IF NOT EXISTS payments (
  id {{ID}}, order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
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
  id {{ID}}, order_id BIGINT UNIQUE NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  courier_code TEXT NOT NULL REFERENCES couriers(code), consignment_id TEXT, rider_name TEXT, rider_phone TEXT,
  eta TEXT, weight_kg DOUBLE PRECISION, cod_amount INTEGER NOT NULL DEFAULT 0, sub_status TEXT,
  created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shipments_consignment ON shipments(consignment_id);

CREATE TABLE IF NOT EXISTS order_events (
  id {{ID}}, order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT, title TEXT NOT NULL, detail TEXT, location TEXT, actor TEXT, is_public INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_order ON order_events(order_id, created_at);
`;
const schemaFor = (pg) => SCHEMA.replace(/\{\{ID\}\}/g, pg ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT');

/* ---------------------------------------------------------------- engines */
function makeExec(runQuery) {
  const q = (sql, params = []) => runQuery(sql, params);
  return {
    q,
    all: async (sql, p) => (await q(sql, p)).rows,
    one: async (sql, p) => (await q(sql, p)).rows[0],
    run: async (sql, p) => (await q(sql, p)).rowCount
  };
}

let base, tx, closeDb;

if (isPg) {
  // PG_DRIVER lets the test-suite plug in a stand-in driver; production always uses the real `pg` package.
  const pg = require(process.env.PG_DRIVER || 'pg');
  if (pg.types) { pg.types.setTypeParser(20, Number); pg.types.setTypeParser(1700, Number); } // BIGINT / NUMERIC -> JS numbers
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 15_000 });
  pool.on('error', (e) => console.error('[db] idle connection error:', e.message)); // Neon drops idle connections; don't crash
  base = makeExec((sql, params) => pool.query(sql, params));
  tx = async (fn) => {
    const c = await pool.connect();
    let broken = false;
    try {
      await c.query('BEGIN');
      const r = await fn(makeExec((sql, params) => c.query(sql, params)));
      await c.query('COMMIT');
      return r;
    } catch (e) {
      try { await c.query('ROLLBACK'); } catch (_) { broken = true; }
      throw e;
    } finally { c.release(broken ? new Error('rollback failed') : undefined); }
  };
  closeDb = () => pool.end();
  base._pool = pool;
} else {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(config.dbFile), { recursive: true });
  const sqlite = new DatabaseSync(config.dbFile);
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const cache = new Map();
  const exec = makeExec(async (sql, params) => {
    const s = sql.replace(/\$(\d+)/g, '?$1');
    let st = cache.get(s);
    if (!st) { st = sqlite.prepare(s); cache.set(s, st); }
    const args = params.map((v) => (v === undefined ? null : v));
    if (/^\s*(select|with)\b/i.test(s) || /\breturning\b/i.test(s)) { const rows = st.all(...args); return { rows, rowCount: rows.length }; }
    return { rows: [], rowCount: Number(st.run(...args).changes) };
  });
  base = exec;
  let chain = Promise.resolve(); // one transaction at a time on the single connection
  tx = (fn) => {
    const run = async () => {
      sqlite.exec('BEGIN IMMEDIATE');
      try { const r = await fn(exec); sqlite.exec('COMMIT'); return r; } catch (e) { try { sqlite.exec('ROLLBACK'); } catch (_) {} throw e; }
    };
    const p = chain.then(run, run);
    chain = p.catch(() => {});
    return p;
  };
  closeDb = async () => sqlite.close();
  base._exec = (sql) => sqlite.exec(sql);
}

const isUnique = (e) => !!e && (e.code === '23505' || /UNIQUE constraint failed/i.test(String(e.message)));

/* ---------------------------------------------------------------- catalog + seed */
function loadCatalog() {
  const src = fs.readFileSync(path.join(config.publicDir, 'assets', 'js', 'products-data.js'), 'utf8');
  const ctx = { window: {} };
  vm.runInNewContext(src, ctx, { timeout: 1000 });
  return ctx.window.VELORA;
}
const catalog = loadCatalog();

async function seed(t) {
  for (const p of catalog.products)
    await t.run('INSERT INTO products (id,name,collection,price,sale_price,image,url,stock) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
      [p.id, p.name, p.col, p.price, p.sale || null, p.img, p.url, 100]);
  const d = config.defaults;
  const settings = {
    ship_dhaka: catalog.shipDhaka ?? d.ship_dhaka, ship_other: catalog.shipOut ?? d.ship_other, free_over: catalog.freeOver ?? d.free_over,
    bkash_number: d.bkash_number, nagad_number: d.nagad_number, unpaid_card_expiry_min: d.unpaid_card_expiry_min, order_seq: 100000
  };
  for (const [k, v] of Object.entries(settings)) await t.run('INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT DO NOTHING', [k, String(v)]);
  const couriers = [['pathao', 'Pathao', 'https://merchant.pathao.com/tracking?consignment_id={id}', 1], ['steadfast', 'Steadfast', 'https://steadfast.com.bd/t/{id}', 0],
    ['redx', 'RedX', 'https://redx.com.bd/track-parcel/?trackingId={id}', 0], ['paperfly', 'Paperfly', null, 0], ['ecourier', 'eCourier', null, 0]];
  for (const c of couriers) await t.run('INSERT INTO couriers (code,name,tracking_url,is_default) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', c);
  const coupons = [['WELCOME10', 'percent', 10, 1500, 500, 500], ['EID200', 'fixed', 200, 2500, null, 300], ['FREESHIP', 'freeship', 0, 1000, null, null]];
  for (const c of coupons) await t.run('INSERT INTO coupons (code,type,value,min_subtotal,max_discount,usage_limit,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING', [...c, now()]);
}

let initPromise;
function init() {
  if (!initPromise) {
    initPromise = (async () => {
      if (isPg) {
        // Serialise schema creation if several instances boot at once.
        await base._pool.query('SELECT pg_advisory_lock(727001)').catch(() => {});
        const c = await base._pool.connect();
        try {
          await c.query('SELECT pg_advisory_lock(727001)');
          await c.query(schemaFor(true));
          await tx(seed);
          await c.query('SELECT pg_advisory_unlock(727001)');
        } finally { c.release(); }
      } else {
        base._exec(schemaFor(false));
        await tx(seed);
      }
    })();
  }
  return initPromise;
}

/* ---------------------------------------------------------------- settings */
const getSetting = async (k, fallback = '') => { const r = await base.one('SELECT value FROM settings WHERE key = $1', [k]); return r ? r.value : fallback; };
const getNum = async (k) => Number(await getSetting(k, '0')) || 0;
const setSetting = (k, v) => base.run('INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [k, String(v)]);

module.exports = {
  isPg, now, init, tx, close: () => closeDb(), catalog, isUnique, getSetting, getNum, setSetting, schemaFor,
  q: base.q, all: base.all, one: base.one, run: base.run,
  // dialect helpers for the few places SQL differs
  forUpdate: isPg ? ' FOR UPDATE' : '', like: isPg ? 'ILIKE' : 'LIKE'
};
