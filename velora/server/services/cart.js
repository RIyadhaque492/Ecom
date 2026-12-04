'use strict';
// `t` is the shared db handle or a transaction handle.
const db = require('../db');
const { bad, HttpError, parseCookies, cookieHeader, addCookie } = require('../lib/http');
const { str, int, randomToken } = require('../lib/validate');

const SIZES = ['S', 'M', 'L', 'XL', 'XXL'];
const MAX_QTY = 20;
const CART_COOKIE = 'vcart';
const CART_TTL = 30 * 24 * 3600;
const DISTRICTS = new Set(db.catalog.districts);

/* ---------- cart identity (opaque cookie, server keeps the contents) ---------- */
async function cartId(req, res, create) {
  let id = parseCookies(req)[CART_COOKIE];
  if (id && !/^[A-Za-z0-9_-]{20,64}$/.test(id)) id = null;
  if (id && !(await db.one('SELECT 1 AS x FROM carts WHERE id = $1', [id]))) id = null;
  if (!id && create) {
    id = randomToken(24);
    await db.run('INSERT INTO carts (id, updated_at) VALUES ($1,$2)', [id, db.now()]);
  }
  if (id && res) addCookie(res, cookieHeader(req, CART_COOKIE, id, { maxAge: CART_TTL }));
  return id || null;
}

/* ---------- pricing ---------- */
const unitPrice = (p) => p.sale_price || p.price;

async function shippingFee(t, district, subtotal) {
  const free = await db.getNum('free_over');
  if (free && subtotal >= free) return 0;
  return district === 'Dhaka' ? db.getNum('ship_dhaka') : db.getNum('ship_other');
}

async function evaluateCoupon(t, code, subtotal) {
  if (!code) return { coupon: null };
  const c = await t.one('SELECT * FROM coupons WHERE code = $1', [String(code).toUpperCase()]);
  const n = db.now();
  if (!c || !c.active) return { error: 'That coupon code is not valid.' };
  if (c.starts_at && c.starts_at > n) return { error: 'That coupon is not active yet.' };
  if (c.expires_at && c.expires_at < n) return { error: 'That coupon has expired.' };
  if (c.usage_limit != null && c.used_count >= c.usage_limit) return { error: 'That coupon has been fully used.' };
  if (subtotal < c.min_subtotal) return { error: `Spend ৳${c.min_subtotal.toLocaleString('en-US')} or more to use this coupon.` };
  return { coupon: c };
}

function applyCoupon(coupon, subtotal, shipping) {
  if (!coupon) return { discount: 0, shipping };
  if (coupon.type === 'freeship') return { discount: 0, shipping: 0 };
  let d = coupon.type === 'percent' ? Math.floor((subtotal * coupon.value) / 100) : coupon.value;
  if (coupon.max_discount != null) d = Math.min(d, coupon.max_discount);
  return { discount: Math.max(0, Math.min(d, subtotal)), shipping };
}

const loadItems = (t, cid) => (cid ? t.all(`SELECT ci.id, ci.product_id, ci.size, ci.color, ci.qty, p.name, p.image, p.url, p.price, p.sale_price, p.stock, p.active
    FROM cart_items ci JOIN products p ON p.id = ci.product_id WHERE ci.cart_id = $1 ORDER BY ci.id`, [cid]) : []);

/** The one place totals are computed. Used for display AND for placing the order. */
async function quote(t, cid, district) {
  const rows = (await loadItems(t, cid)).filter((r) => r.active);
  const items = rows.map((r) => ({
    id: r.id, productId: r.product_id, name: r.name, image: r.image, url: r.url, size: r.size, color: r.color, qty: r.qty,
    unitPrice: unitPrice(r), listPrice: r.price, lineTotal: unitPrice(r) * r.qty, stock: r.stock, inStock: r.stock >= r.qty
  }));
  const subtotal = items.reduce((a, i) => a + i.lineTotal, 0);
  const cart = cid ? await t.one('SELECT coupon_code FROM carts WHERE id = $1', [cid]) : null;
  const ev = await evaluateCoupon(t, cart && cart.coupon_code, subtotal);
  let shipping = district && DISTRICTS.has(district) ? await shippingFee(t, district, subtotal) : null;
  let discount = 0;
  if (ev.coupon) {
    const r = applyCoupon(ev.coupon, subtotal, shipping);
    discount = r.discount; if (shipping !== null) shipping = r.shipping;
  }
  return {
    items, count: items.reduce((a, i) => a + i.qty, 0), subtotal, discount, shipping, total: subtotal - discount + (shipping || 0),
    coupon: ev.coupon ? { code: ev.coupon.code, type: ev.coupon.type, freeShipping: ev.coupon.type === 'freeship' } : null,
    couponError: cart && cart.coupon_code && ev.error ? ev.error : null,
    freeOver: await db.getNum('free_over'), _coupon: ev.coupon || null
  };
}
const publicQuote = (q) => { const { _coupon, ...rest } = q; return rest; };

/* ---------- mutations ---------- */
const touch = (cid) => db.run('UPDATE carts SET updated_at = $1 WHERE id = $2', [db.now(), cid]);

async function addItem(cid, { productId, size, color, qty }) {
  productId = str(productId, { field: 'Product', max: 80 });
  size = str(size, { field: 'Size', max: 5 });
  color = str(color, { field: 'Colour', max: 40, required: false });
  qty = int(qty ?? 1, { min: 1, max: MAX_QTY, field: 'Quantity' });
  if (!SIZES.includes(size)) throw bad('Please choose a valid size.');
  const p = await db.one('SELECT * FROM products WHERE id = $1 AND active = 1', [productId]);
  if (!p) throw new HttpError(404, 'That shirt is no longer available.');
  const existing = await db.one('SELECT id, qty FROM cart_items WHERE cart_id = $1 AND product_id = $2 AND size = $3 AND color = $4', [cid, productId, size, color]);
  const nextQty = Math.min(MAX_QTY, (existing ? existing.qty : 0) + qty);
  if (nextQty > p.stock) throw bad(p.stock > 0 ? `Only ${p.stock} left in stock.` : 'Sorry, this shirt is sold out.');
  // upsert: two quick taps on "Add to bag" can't create duplicate lines
  await db.run(`INSERT INTO cart_items (cart_id,product_id,size,color,qty) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (cart_id,product_id,size,color) DO UPDATE SET qty = excluded.qty`, [cid, productId, size, color, nextQty]);
  await touch(cid);
}

async function setQty(cid, itemId, qty) {
  qty = int(qty, { min: 1, max: MAX_QTY, field: 'Quantity' });
  const row = await db.one('SELECT ci.id, p.stock FROM cart_items ci JOIN products p ON p.id = ci.product_id WHERE ci.id = $1 AND ci.cart_id = $2', [itemId, cid]);
  if (!row) throw new HttpError(404, 'Item not in your bag');
  if (qty > row.stock) throw bad(`Only ${row.stock} left in stock.`);
  await db.run('UPDATE cart_items SET qty = $1 WHERE id = $2', [qty, itemId]);
  await touch(cid);
}

async function removeItem(cid, itemId) {
  await db.run('DELETE FROM cart_items WHERE id = $1 AND cart_id = $2', [itemId, cid]);
  await touch(cid);
}

async function setCoupon(cid, code) {
  code = str(code, { field: 'Coupon', max: 30 }).toUpperCase();
  const q = await quote(db, cid, null);
  const ev = await evaluateCoupon(db, code, q.subtotal);
  if (ev.error) throw bad(ev.error);
  await db.run('UPDATE carts SET coupon_code = $1 WHERE id = $2', [code, cid]);
  await touch(cid);
}
const clearCoupon = (cid) => db.run('UPDATE carts SET coupon_code = NULL WHERE id = $1', [cid]);

/** Import a cart the visitor built before the backend existed (localStorage), once. Prices are NOT taken from the client. */
async function mergeLegacy(cid, items) {
  if (!Array.isArray(items)) return;
  for (const i of items.slice(0, 30)) {
    try { await addItem(cid, { productId: i.id, size: i.size, color: i.color || '', qty: i.qty || 1 }); } catch (_) { /* skip invalid lines */ }
  }
}

setInterval(() => { db.run('DELETE FROM carts WHERE updated_at < $1', [db.now() - CART_TTL * 1000]).catch(() => {}); }, 6 * 3600_000).unref();

module.exports = { SIZES, DISTRICTS, cartId, quote, publicQuote, addItem, setQty, removeItem, setCoupon, clearCoupon, mergeLegacy, evaluateCoupon, applyCoupon, shippingFee };
