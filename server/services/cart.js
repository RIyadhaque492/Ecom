'use strict';
const { db, now, getNum, catalog } = require('../db');
const { bad, HttpError, parseCookies, cookieHeader, addCookie } = require('../lib/http');
const { str, int, randomToken } = require('../lib/validate');

const SIZES = ['S', 'M', 'L', 'XL', 'XXL'];
const MAX_QTY = 20;
const CART_COOKIE = 'vcart';
const CART_TTL = 30 * 24 * 3600;
const DISTRICTS = new Set(catalog.districts);

/* ---------- cart identity (opaque cookie, server keeps the contents) ---------- */
function cartId(req, res, create) {
  let id = parseCookies(req)[CART_COOKIE];
  if (id && !/^[A-Za-z0-9_-]{20,64}$/.test(id)) id = null;
  if (id && !db.prepare('SELECT 1 FROM carts WHERE id = ?').get(id)) id = null;
  if (!id && create) {
    id = randomToken(24);
    db.prepare('INSERT INTO carts (id, updated_at) VALUES (?,?)').run(id, now());
  }
  if (id && res) addCookie(res, cookieHeader(CART_COOKIE, id, { maxAge: CART_TTL }));
  return id || null;
}

/* ---------- pricing ---------- */
const unitPrice = (p) => p.sale_price || p.price;

function shippingFee(district, subtotal) {
  const free = getNum('free_over');
  if (free && subtotal >= free) return 0;
  return district === 'Dhaka' ? getNum('ship_dhaka') : getNum('ship_other');
}

function evaluateCoupon(code, subtotal) {
  if (!code) return { coupon: null };
  const c = db.prepare('SELECT * FROM coupons WHERE code = ?').get(String(code).toUpperCase());
  const t = now();
  if (!c || !c.active) return { error: 'That coupon code is not valid.' };
  if (c.starts_at && c.starts_at > t) return { error: 'That coupon is not active yet.' };
  if (c.expires_at && c.expires_at < t) return { error: 'That coupon has expired.' };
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

function loadItems(cid) {
  if (!cid) return [];
  return db.prepare(`SELECT ci.id, ci.product_id, ci.size, ci.color, ci.qty, p.name, p.image, p.url, p.price, p.sale_price, p.stock, p.active
    FROM cart_items ci JOIN products p ON p.id = ci.product_id WHERE ci.cart_id = ? ORDER BY ci.id`).all(cid);
}

/** The one place totals are computed. Used for display AND for placing the order. */
function quote(cid, district) {
  const rows = loadItems(cid).filter((r) => r.active);
  const items = rows.map((r) => ({
    id: r.id, productId: r.product_id, name: r.name, image: r.image, url: r.url, size: r.size, color: r.color, qty: r.qty,
    unitPrice: unitPrice(r), listPrice: r.price, lineTotal: unitPrice(r) * r.qty, stock: r.stock, inStock: r.stock >= r.qty
  }));
  const subtotal = items.reduce((a, i) => a + i.lineTotal, 0);
  const cart = cid ? db.prepare('SELECT coupon_code FROM carts WHERE id = ?').get(cid) : null;
  const ev = evaluateCoupon(cart && cart.coupon_code, subtotal);
  let shipping = district && DISTRICTS.has(district) ? shippingFee(district, subtotal) : null;
  let discount = 0;
  if (ev.coupon) {
    const r = applyCoupon(ev.coupon, subtotal, shipping);
    discount = r.discount; if (shipping !== null) shipping = r.shipping;
  }
  const total = subtotal - discount + (shipping || 0);
  return {
    items, count: items.reduce((a, i) => a + i.qty, 0), subtotal, discount, shipping, total,
    coupon: ev.coupon ? { code: ev.coupon.code, type: ev.coupon.type, freeShipping: ev.coupon.type === 'freeship' } : null,
    couponError: cart && cart.coupon_code && ev.error ? ev.error : null,
    freeOver: getNum('free_over'), _coupon: ev.coupon || null
  };
}
const publicQuote = (q) => { const { _coupon, ...rest } = q; return rest; };

/* ---------- mutations ---------- */
function touch(cid) { db.prepare('UPDATE carts SET updated_at = ? WHERE id = ?').run(now(), cid); }

function addItem(cid, { productId, size, color, qty }) {
  productId = str(productId, { field: 'Product', max: 80 });
  size = str(size, { field: 'Size', max: 5 });
  color = str(color, { field: 'Colour', max: 40, required: false });
  qty = int(qty ?? 1, { min: 1, max: MAX_QTY, field: 'Quantity' });
  if (!SIZES.includes(size)) throw bad('Please choose a valid size.');
  const p = db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(productId);
  if (!p) throw new HttpError(404, 'That shirt is no longer available.');
  const existing = db.prepare('SELECT id, qty FROM cart_items WHERE cart_id=? AND product_id=? AND size=? AND color=?').get(cid, productId, size, color);
  const nextQty = Math.min(MAX_QTY, (existing ? existing.qty : 0) + qty);
  if (nextQty > p.stock) throw bad(p.stock > 0 ? `Only ${p.stock} left in stock.` : 'Sorry, this shirt is sold out.');
  if (existing) db.prepare('UPDATE cart_items SET qty = ? WHERE id = ?').run(nextQty, existing.id);
  else db.prepare('INSERT INTO cart_items (cart_id,product_id,size,color,qty) VALUES (?,?,?,?,?)').run(cid, productId, size, color, nextQty);
  touch(cid);
}

function setQty(cid, itemId, qty) {
  qty = int(qty, { min: 1, max: MAX_QTY, field: 'Quantity' });
  const row = db.prepare('SELECT ci.id, p.stock FROM cart_items ci JOIN products p ON p.id = ci.product_id WHERE ci.id = ? AND ci.cart_id = ?').get(itemId, cid);
  if (!row) throw new HttpError(404, 'Item not in your bag');
  if (qty > row.stock) throw bad(`Only ${row.stock} left in stock.`);
  db.prepare('UPDATE cart_items SET qty = ? WHERE id = ?').run(qty, itemId);
  touch(cid);
}

function removeItem(cid, itemId) {
  db.prepare('DELETE FROM cart_items WHERE id = ? AND cart_id = ?').run(itemId, cid);
  touch(cid);
}

function setCoupon(cid, code) {
  code = str(code, { field: 'Coupon', max: 30 }).toUpperCase();
  const q = quote(cid, null);
  const ev = evaluateCoupon(code, q.subtotal);
  if (ev.error) throw bad(ev.error);
  db.prepare('UPDATE carts SET coupon_code = ? WHERE id = ?').run(code, cid);
  touch(cid);
}
function clearCoupon(cid) { db.prepare('UPDATE carts SET coupon_code = NULL WHERE id = ?').run(cid); }

/** Import a cart the visitor built before the backend existed (localStorage), once. Prices are NOT taken from the client. */
function mergeLegacy(cid, items) {
  if (!Array.isArray(items)) return;
  for (const i of items.slice(0, 30)) {
    try { addItem(cid, { productId: i.id, size: i.size, color: i.color || '', qty: i.qty || 1 }); } catch (_) { /* skip invalid lines */ }
  }
}

setInterval(() => {
  try { db.prepare('DELETE FROM carts WHERE updated_at < ?').run(now() - CART_TTL * 1000); } catch (_) {}
}, 6 * 3600_000).unref();

module.exports = { SIZES, DISTRICTS, cartId, quote, publicQuote, addItem, setQty, removeItem, setCoupon, clearCoupon, mergeLegacy, evaluateCoupon, applyCoupon, shippingFee };
