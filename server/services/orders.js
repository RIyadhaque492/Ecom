'use strict';
const db = require('../db');
const { bad, HttpError } = require('../lib/http');
const { str, phone, email, safeEqual, randomToken } = require('../lib/validate');
const cart = require('./cart');
const core = require('./core');

const METHODS = ['cod', 'bkash', 'nagad', 'card'];
const WALLETS = ['bkash', 'nagad'];
const TRX_RE = /^[A-Z0-9]{8,12}$/;
const TRX_USED = 'This transaction ID has already been used on another order.';

const TRANSITIONS = {
  Pending: ['Confirmed', 'Cancelled'],
  Confirmed: ['Packed', 'Cancelled'],
  Packed: ['Shipped', 'Cancelled'],
  Shipped: ['Delivered', 'Returned'],
  Delivered: ['Returned'],
  Cancelled: [], Returned: []
};

function normTrx(v) {
  const t = str(v, { field: 'Transaction ID', max: 30 }).toUpperCase().replace(/\s+/g, '');
  if (!TRX_RE.test(t)) throw bad('Enter the transaction ID exactly as shown in your bKash/Nagad confirmation (8-12 letters/numbers).');
  return t;
}

async function nextOrderNo(t) {
  const r = await t.one("UPDATE settings SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'order_seq' RETURNING value");
  return 'VL' + r.value;
}

/** Create an order from the visitor's server-side cart. Everything is re-priced and stock-checked inside one transaction. */
async function createOrder(cid, input) {
  const customer = {
    name: str(input.name, { field: 'Full name', min: 2, max: 80 }),
    phone: phone(input.phone),
    email: email(input.email),
    district: str(input.district, { field: 'District', max: 40 }),
    address: str(input.address, { field: 'Address', min: 8, max: 300 }),
    note: str(input.note, { field: 'Note', max: 300, required: false })
  };
  if (!cart.DISTRICTS.has(customer.district)) throw bad('Please choose a valid district.');
  const pay = input.payment && typeof input.payment === 'object' ? input.payment : {};
  const method = String(pay.method || '');
  if (!METHODS.includes(method)) throw bad('Please choose a payment method.');
  const trx = WALLETS.includes(method) ? normTrx(pay.trxId) : null;

  return db.tx(async (t) => {
    const q = await cart.quote(t, cid, customer.district);
    if (!q.items.length) throw bad('Your bag is empty.');
    for (const i of q.items) if (!i.inStock) throw bad(`Sorry, "${i.name}" no longer has enough stock (${i.stock} left). Please update your bag.`);
    if (q.couponError) throw bad(q.couponError);

    if (trx && await t.one("SELECT 1 AS x FROM payments WHERE method = $1 AND trx_id = $2 AND status NOT IN ('rejected','failed')", [method, trx])) throw bad(TRX_USED);

    const ts = db.now();
    const orderNo = await nextOrderNo(t);
    const token = randomToken(18);
    const order = await t.one(`INSERT INTO orders (order_no,access_token,status,customer_name,phone,email,district,address,note,subtotal,shipping,discount,total,coupon_code,payment_method,payment_status,created_at,updated_at)
      VALUES ($1,$2,'Pending',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`, [
      orderNo, token, customer.name, customer.phone, customer.email || null, customer.district, customer.address, customer.note || null,
      q.subtotal, q.shipping, q.discount, q.total, q.coupon ? q.coupon.code : null, method, WALLETS.includes(method) ? 'verifying' : 'unpaid', ts, ts]);
    const orderId = order.id;

    for (const i of q.items) {
      // atomic "only if enough stock" decrement: two buyers can never both get the last shirt
      if ((await t.run('UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock >= $1', [i.qty, i.productId])) !== 1) throw bad(`Sorry, "${i.name}" just sold out.`);
      await t.run('INSERT INTO order_items (order_id,product_id,name,image,size,color,unit_price,qty,line_total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [orderId, i.productId, i.name, i.image, i.size, i.color, i.unitPrice, i.qty, i.lineTotal]);
    }

    if (q.coupon && (await t.run('UPDATE coupons SET used_count = used_count + 1 WHERE code = $1 AND (usage_limit IS NULL OR used_count < usage_limit)', [q.coupon.code])) !== 1)
      throw bad('That coupon has just been fully used.');

    try {
      await t.run('INSERT INTO payments (order_id,kind,method,provider,amount,status,trx_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [orderId, 'charge', method, method === 'card' ? 'gateway' : method === 'cod' ? 'cash' : 'wallet', q.total, WALLETS.includes(method) ? 'verifying' : 'pending', trx, ts, ts]);
    } catch (e) { if (db.isUnique(e)) throw bad(TRX_USED); throw e; }

    await core.addEvent(t, orderId, { status: 'Pending', title: 'Order placed', detail: 'We received your order and will confirm it shortly.', actor: 'customer', at: ts });
    if (trx) await core.addEvent(t, orderId, { title: `Payment submitted (${method === 'bkash' ? 'bKash' : 'Nagad'} ${trx})`, detail: 'Waiting for our team to verify the transaction.', actor: 'customer', at: ts });

    await t.run('DELETE FROM cart_items WHERE cart_id = $1', [cid]);
    await t.run('UPDATE carts SET coupon_code = NULL WHERE id = $1', [cid]);
    await core.recalcPaymentStatus(t, orderId);
    return t.one('SELECT * FROM orders WHERE id = $1', [orderId]);
  });
}

/* ---------- customer-side access control: order number + (secret link token OR the phone used at checkout) ---------- */
async function authorizeCustomer(orderNo, { token, phone: ph }) {
  const o = await core.getOrderByNo(db, String(orderNo || ''));
  let ok = false;
  if (o && token) ok = safeEqual(o.access_token, String(token));
  else if (o && ph) { try { ok = safeEqual(o.phone, phone(ph)); } catch (_) { ok = false; } }
  // Same message either way so order numbers can't be probed.
  if (!o || !ok) throw new HttpError(404, 'We could not find an order with those details. Check the order number and the mobile number used at checkout.');
  return o;
}

async function summary(o) {
  const pay = await db.one("SELECT method, status, trx_id FROM payments WHERE order_id = $1 AND kind = 'charge' ORDER BY id DESC LIMIT 1", [o.id]);
  return {
    orderNo: o.order_no, status: o.status, createdAt: o.created_at,
    customer: { name: o.customer_name, phone: o.phone, district: o.district, address: o.address },
    items: (await core.orderItems(db, o.id)).map((i) => ({ name: i.name, image: i.image, size: i.size, color: i.color, qty: i.qty, unitPrice: i.unit_price, lineTotal: i.line_total })),
    subtotal: o.subtotal, shipping: o.shipping, discount: o.discount, total: o.total, couponCode: o.coupon_code,
    payment: { method: o.payment_method, status: o.payment_status, trxId: pay && pay.trx_id ? pay.trx_id : null },
    canRetryPayment: o.payment_method === 'card' && ['unpaid', 'failed'].includes(o.payment_status) && o.status === 'Pending',
    canResubmitTrx: WALLETS.includes(o.payment_method) && o.payment_status === 'failed' && o.status === 'Pending'
  };
}

/* ---------- status machine (admin + courier webhook) ---------- */
async function changeStatus(o, next, { actor = 'admin', note = null } = {}) {
  if (!TRANSITIONS[o.status]) throw bad('Unknown current status');
  if (!TRANSITIONS[o.status].includes(next)) throw bad(`An order that is ${o.status} cannot be moved to ${next}.`);
  return db.tx(async (t) => {
    const cur = await core.lockOrder(t, o.id);
    if (cur.status !== o.status) throw new HttpError(409, 'This order was just updated by someone else. Reload and try again.');
    const ship = await t.one('SELECT s.*, c.name AS courier_name FROM shipments s JOIN couriers c ON c.code = s.courier_code WHERE s.order_id = $1', [o.id]);

    if (next === 'Confirmed' && cur.payment_method !== 'cod' && cur.payment_status !== 'paid')
      throw bad('Verify the customer\'s payment before confirming this order.');
    if (next === 'Shipped' && !ship) throw bad('Assign a courier to this order before marking it as shipped.');

    const ts = db.now();
    await t.run('UPDATE orders SET status = $1, updated_at = $2 WHERE id = $3', [next, ts, o.id]);

    const titles = {
      Confirmed: 'Order confirmed', Packed: 'Packed and ready for the courier',
      Shipped: `Handed to ${ship ? ship.courier_name : 'courier'}`, Delivered: 'Delivered - enjoy your shirt!',
      Cancelled: 'Order cancelled', Returned: 'Parcel returned to us'
    };
    await core.addEvent(t, o.id, { status: next, title: titles[next], detail: note, actor });

    if (next === 'Shipped' && ship) await t.run('UPDATE shipments SET sub_status = $1, updated_at = $2 WHERE id = $3', ['Picked up', ts, ship.id]);
    if (next === 'Delivered') {
      if (cur.payment_method === 'cod') {
        await t.run("UPDATE payments SET status = 'paid', note = 'Cash collected on delivery', updated_at = $1 WHERE order_id = $2 AND kind = 'charge' AND status = 'pending'", [ts, o.id]);
        await core.addEvent(t, o.id, { title: `Cash collected on delivery (৳${cur.total.toLocaleString('en-US')})`, actor, isPublic: false });
      }
      if (ship) await t.run("UPDATE shipments SET sub_status = 'Delivered', updated_at = $1 WHERE id = $2", [ts, ship.id]);
    }
    if (next === 'Cancelled' || next === 'Returned') {
      await core.restoreStock(t, o.id);
      if (cur.coupon_code) await t.run('UPDATE coupons SET used_count = CASE WHEN used_count > 0 THEN used_count - 1 ELSE 0 END WHERE code = $1', [cur.coupon_code]);
      await t.run("UPDATE payments SET status = 'failed', note = $1, updated_at = $2 WHERE order_id = $3 AND kind = 'charge' AND status IN ('pending','verifying')", [`Order ${next.toLowerCase()}`, ts, o.id]);
      if (cur.payment_status === 'paid') await core.addEvent(t, o.id, { title: 'Payment was received - a refund may be due', actor: 'system', isPublic: false });
      if (ship) await t.run('UPDATE shipments SET sub_status = $1, updated_at = $2 WHERE id = $3', [next, ts, ship.id]);
    }
    await core.recalcPaymentStatus(t, o.id);
    return t.one('SELECT * FROM orders WHERE id = $1', [o.id]);
  });
}

/** Cancel card orders that were never paid (stock would otherwise stay locked forever). */
async function sweepUnpaidCardOrders() {
  const cutoff = db.now() - (await db.getNum('unpaid_card_expiry_min')) * 60_000;
  const stale = await db.all("SELECT * FROM orders WHERE status = 'Pending' AND payment_method = 'card' AND payment_status IN ('unpaid','failed') AND created_at < $1", [cutoff]);
  for (const o of stale) { try { await changeStatus(o, 'Cancelled', { actor: 'system', note: 'Card payment was not completed in time.' }); } catch (_) {} }
  return stale.length;
}
setInterval(() => { sweepUnpaidCardOrders().catch((e) => console.error('sweep failed', e.message)); }, 5 * 60_000).unref();

module.exports = { METHODS, WALLETS, TRANSITIONS, normTrx, createOrder, authorizeCustomer, summary, changeStatus, sweepUnpaidCardOrders };
