'use strict';
// `t` is either the shared db handle or a transaction handle - both expose q/one/all/run.
const db = require('../db');
const { HttpError } = require('../lib/http');

const STAGES = ['Placed', 'Confirmed', 'Packed', 'Shipped', 'Delivered']; // storefront progress bar
const STATUS_STAGE = { Pending: 0, Confirmed: 1, Packed: 2, Shipped: 3, Delivered: 5, Cancelled: -1, Returned: -1 };

const getOrderByNo = (t, no) => t.one('SELECT * FROM orders WHERE order_no = $1', [String(no).toUpperCase()]);
async function mustOrder(t, no) {
  const o = await getOrderByNo(t, no);
  if (!o) throw new HttpError(404, 'Order not found');
  return o;
}
/** Row-lock an order inside a transaction so two admins/webhooks can't change it at the same moment. */
const lockOrder = (t, id) => t.one('SELECT * FROM orders WHERE id = $1' + db.forUpdate, [id]);

const addEvent = (t, orderId, { status = null, title, detail = null, location = null, actor = 'system', isPublic = true, at = db.now() }) =>
  t.run('INSERT INTO order_events (order_id,status,title,detail,location,actor,is_public,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [orderId, status, title, detail, location, actor, isPublic ? 1 : 0, at]);

/** Derive orders.payment_status from the payments ledger. */
async function recalcPaymentStatus(t, orderId) {
  const o = await t.one('SELECT total FROM orders WHERE id = $1', [orderId]);
  const charges = await t.all("SELECT status FROM payments WHERE order_id = $1 AND kind = 'charge' ORDER BY id DESC", [orderId]);
  const refunded = (await t.one("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE order_id = $1 AND kind = 'refund' AND status = 'refunded'", [orderId])).s;
  let st = 'unpaid';
  if (charges.some((c) => c.status === 'paid')) st = refunded >= o.total ? 'refunded' : refunded > 0 ? 'partial_refund' : 'paid';
  else if (charges[0]) st = charges[0].status === 'verifying' ? 'verifying' : ['failed', 'rejected'].includes(charges[0].status) ? 'failed' : 'unpaid';
  await t.run('UPDATE orders SET payment_status = $1, updated_at = $2 WHERE id = $3', [st, db.now(), orderId]);
  return st;
}

async function restoreStock(t, orderId) {
  const items = await t.all('SELECT product_id, qty FROM order_items WHERE order_id = $1', [orderId]);
  for (const i of items) await t.run('UPDATE products SET stock = stock + $1 WHERE id = $2', [i.qty, i.product_id]);
}

const orderItems = (t, orderId) =>
  t.all('SELECT product_id, name, image, size, color, unit_price, qty, line_total FROM order_items WHERE order_id = $1 ORDER BY id', [orderId]);

async function publicUrlFor(t, courierCode, consignment) {
  if (!consignment) return null;
  const c = await t.one('SELECT tracking_url FROM couriers WHERE code = $1', [courierCode]);
  return c && c.tracking_url ? c.tracking_url.replace('{id}', encodeURIComponent(consignment)) : null;
}

module.exports = { STAGES, STATUS_STAGE, getOrderByNo, mustOrder, lockOrder, addEvent, recalcPaymentStatus, restoreStock, orderItems, publicUrlFor };
