'use strict';
const { db, tx, now, getNum } = require('../db');
const { bad, HttpError } = require('../lib/http');
const { str, phone, email, safeEqual } = require('../lib/validate');
const cart = require('./cart');
const core = require('./core');

const METHODS = ['cod', 'bkash', 'nagad', 'card'];
const WALLETS = ['bkash', 'nagad'];
const TRX_RE = /^[A-Z0-9]{8,12}$/;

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

function nextOrderNo() {
  db.prepare("UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'order_seq'").run();
  return 'VL' + db.prepare("SELECT value FROM settings WHERE key = 'order_seq'").get().value;
}

/** Create an order from the visitor's server-side cart. Everything is re-priced and stock-checked here. */
function createOrder(cid, input) {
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

  return tx(() => {
    const q = cart.quote(cid, customer.district);
    if (!q.items.length) throw bad('Your bag is empty.');
    for (const i of q.items) if (!i.inStock) throw bad(`Sorry, "${i.name}" no longer has enough stock (${i.stock} left). Please update your bag.`);
    if (q.couponError) throw bad(q.couponError);

    if (trx && db.prepare("SELECT 1 FROM payments WHERE method = ? AND trx_id = ? AND status NOT IN ('rejected','failed')").get(method, trx))
      throw bad('This transaction ID has already been used on another order.');

    const t = now();
    const orderNo = nextOrderNo();
    const token = require('../lib/validate').randomToken(18);
    const orderId = db.prepare(`INSERT INTO orders (order_no,access_token,status,customer_name,phone,email,district,address,note,subtotal,shipping,discount,total,coupon_code,payment_method,payment_status,created_at,updated_at)
      VALUES (?,?,'Pending',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      orderNo, token, customer.name, customer.phone, customer.email || null, customer.district, customer.address, customer.note || null,
      q.subtotal, q.shipping, q.discount, q.total, q.coupon ? q.coupon.code : null, method, method === 'bkash' || method === 'nagad' ? 'verifying' : 'unpaid', t, t
    ).lastInsertRowid;

    const insItem = db.prepare('INSERT INTO order_items (order_id,product_id,name,image,size,color,unit_price,qty,line_total) VALUES (?,?,?,?,?,?,?,?,?)');
    const dec = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?');
    for (const i of q.items) {
      if (dec.run(i.qty, i.productId, i.qty).changes !== 1) throw bad(`Sorry, "${i.name}" just sold out.`);
      insItem.run(orderId, i.productId, i.name, i.image, i.size, i.color, i.unitPrice, i.qty, i.lineTotal);
    }

    if (q.coupon) {
      const r = db.prepare('UPDATE coupons SET used_count = used_count + 1 WHERE code = ? AND (usage_limit IS NULL OR used_count < usage_limit)').run(q.coupon.code);
      if (r.changes !== 1) throw bad('That coupon has just been fully used.');
    }

    db.prepare('INSERT INTO payments (order_id,kind,method,provider,amount,status,trx_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(orderId, 'charge', method, method === 'card' ? 'gateway' : method === 'cod' ? 'cash' : 'wallet', q.total,
        WALLETS.includes(method) ? 'verifying' : 'pending', trx, t, t);

    core.addEvent(orderId, { status: 'Pending', title: 'Order placed', detail: 'We received your order and will confirm it shortly.', actor: 'customer', at: t });
    if (trx) core.addEvent(orderId, { title: `Payment submitted (${method === 'bkash' ? 'bKash' : 'Nagad'} ${trx})`, detail: 'Waiting for our team to verify the transaction.', actor: 'customer', at: t });

    db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cid);
    db.prepare('UPDATE carts SET coupon_code = NULL WHERE id = ?').run(cid);
    core.recalcPaymentStatus(orderId);
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  });
}

/* ---------- customer-side access control: order number + (secret link token OR the phone used at checkout) ---------- */
function authorizeCustomer(orderNo, { token, phone: ph }) {
  const o = core.getOrderByNo(String(orderNo || ''));
  let ok = false;
  if (o && token) ok = safeEqual(o.access_token, String(token));
  else if (o && ph) { try { ok = safeEqual(o.phone, phone(ph)); } catch (_) { ok = false; } }
  // Same message either way so order numbers can't be probed.
  if (!o || !ok) throw new HttpError(404, 'We could not find an order with those details. Check the order number and the mobile number used at checkout.');
  return o;
}

function summary(o) {
  const pay = db.prepare("SELECT method, status, trx_id FROM payments WHERE order_id = ? AND kind = 'charge' ORDER BY id DESC LIMIT 1").get(o.id);
  return {
    orderNo: o.order_no, status: o.status, createdAt: o.created_at,
    customer: { name: o.customer_name, phone: o.phone, district: o.district, address: o.address },
    items: core.orderItems(o.id).map((i) => ({ name: i.name, image: i.image, size: i.size, color: i.color, qty: i.qty, unitPrice: i.unit_price, lineTotal: i.line_total })),
    subtotal: o.subtotal, shipping: o.shipping, discount: o.discount, total: o.total, couponCode: o.coupon_code,
    payment: { method: o.payment_method, status: o.payment_status, trxId: pay && pay.trx_id ? pay.trx_id : null },
    canRetryPayment: ['card'].includes(o.payment_method) && ['unpaid', 'failed'].includes(o.payment_status) && o.status === 'Pending',
    canResubmitTrx: ['bkash', 'nagad'].includes(o.payment_method) && o.payment_status === 'failed' && o.status === 'Pending'
  };
}

/* ---------- status machine (admin + courier webhook) ---------- */
function changeStatus(o, next, { actor = 'admin', note = null } = {}) {
  if (!TRANSITIONS[o.status]) throw bad('Unknown current status');
  if (!TRANSITIONS[o.status].includes(next)) throw bad(`An order that is ${o.status} cannot be moved to ${next}.`);
  return tx(() => {
    const cur = db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id);
    if (cur.status !== o.status) throw new HttpError(409, 'This order was just updated by someone else. Reload and try again.');
    const ship = db.prepare('SELECT s.*, c.name AS courier_name FROM shipments s JOIN couriers c ON c.code = s.courier_code WHERE s.order_id = ?').get(o.id);

    if (next === 'Confirmed' && cur.payment_method !== 'cod' && cur.payment_status !== 'paid')
      throw bad('Verify the customer\'s payment before confirming this order.');
    if (next === 'Shipped' && !ship) throw bad('Assign a courier to this order before marking it as shipped.');

    const t = now();
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(next, t, o.id);

    const titles = {
      Confirmed: 'Order confirmed', Packed: 'Packed and ready for the courier',
      Shipped: `Handed to ${ship ? ship.courier_name : 'courier'}`, Delivered: 'Delivered - enjoy your shirt!',
      Cancelled: 'Order cancelled', Returned: 'Parcel returned to us'
    };
    core.addEvent(o.id, { status: next, title: titles[next], detail: note, actor });

    if (next === 'Shipped' && ship) {
      db.prepare('UPDATE shipments SET sub_status = ?, updated_at = ? WHERE id = ?').run('Picked up', t, ship.id);
    }
    if (next === 'Delivered') {
      if (cur.payment_method === 'cod') {
        db.prepare("UPDATE payments SET status = 'paid', note = 'Cash collected on delivery', updated_at = ? WHERE order_id = ? AND kind = 'charge' AND status = 'pending'").run(t, o.id);
        core.addEvent(o.id, { title: `Cash collected on delivery (৳${cur.total.toLocaleString('en-US')})`, actor, isPublic: false });
      }
      if (ship) db.prepare("UPDATE shipments SET sub_status = 'Delivered', updated_at = ? WHERE id = ?").run(t, ship.id);
    }
    if (next === 'Cancelled' || next === 'Returned') {
      core.restoreStock(o.id);
      if (cur.coupon_code) db.prepare('UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE code = ?').run(cur.coupon_code);
      db.prepare("UPDATE payments SET status = 'failed', note = ?, updated_at = ? WHERE order_id = ? AND kind = 'charge' AND status IN ('pending','verifying')")
        .run(`Order ${next.toLowerCase()}`, t, o.id);
      if (cur.payment_status === 'paid') core.addEvent(o.id, { title: 'Payment was received - a refund may be due', actor: 'system', isPublic: false });
      if (ship) db.prepare('UPDATE shipments SET sub_status = ?, updated_at = ? WHERE id = ?').run(next, t, ship.id);
    }
    core.recalcPaymentStatus(o.id);
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id);
  });
}

/** Cancel card orders that were never paid (stock would otherwise stay locked forever). */
function sweepUnpaidCardOrders() {
  const cutoff = now() - getNum('unpaid_card_expiry_min') * 60_000;
  const stale = db.prepare("SELECT * FROM orders WHERE status = 'Pending' AND payment_method = 'card' AND payment_status IN ('unpaid','failed') AND created_at < ?").all(cutoff);
  for (const o of stale) { try { changeStatus(o, 'Cancelled', { actor: 'system', note: 'Card payment was not completed in time.' }); } catch (_) {} }
  return stale.length;
}
setInterval(() => { try { sweepUnpaidCardOrders(); } catch (e) { console.error('sweep failed', e); } }, 5 * 60_000).unref();

module.exports = { METHODS, WALLETS, TRANSITIONS, normTrx, createOrder, authorizeCustomer, summary, changeStatus, sweepUnpaidCardOrders };
