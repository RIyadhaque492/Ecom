'use strict';
const { db, now, getSetting } = require('../db');
const { HttpError } = require('../lib/http');

const STAGES = ['Placed', 'Confirmed', 'Packed', 'Shipped', 'Delivered']; // storefront progress bar
const STATUS_STAGE = { Pending: 0, Confirmed: 1, Packed: 2, Shipped: 3, Delivered: 5, Cancelled: -1, Returned: -1 };

const getOrderByNo = (no) => db.prepare('SELECT * FROM orders WHERE order_no = ?').get(String(no).toUpperCase());
function mustOrder(no) {
  const o = getOrderByNo(no);
  if (!o) throw new HttpError(404, 'Order not found');
  return o;
}

function addEvent(orderId, { status = null, title, detail = null, location = null, actor = 'system', isPublic = true, at = now() }) {
  db.prepare('INSERT INTO order_events (order_id,status,title,detail,location,actor,is_public,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(orderId, status, title, detail, location, actor, isPublic ? 1 : 0, at);
}

/** Derive orders.payment_status from the payments ledger. */
function recalcPaymentStatus(orderId) {
  const o = db.prepare('SELECT total FROM orders WHERE id = ?').get(orderId);
  const charges = db.prepare("SELECT status FROM payments WHERE order_id = ? AND kind = 'charge' ORDER BY id DESC").all(orderId);
  const refunded = db.prepare("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE order_id = ? AND kind = 'refund' AND status = 'refunded'").get(orderId).s;
  let st = 'unpaid';
  if (charges.some((c) => c.status === 'paid')) st = refunded >= o.total ? 'refunded' : refunded > 0 ? 'partial_refund' : 'paid';
  else if (charges[0]) st = charges[0].status === 'verifying' ? 'verifying' : ['failed', 'rejected'].includes(charges[0].status) ? 'failed' : 'unpaid';
  db.prepare('UPDATE orders SET payment_status = ?, updated_at = ? WHERE id = ?').run(st, now(), orderId);
  return st;
}

function restoreStock(orderId) {
  const items = db.prepare('SELECT product_id, qty FROM order_items WHERE order_id = ?').all(orderId);
  const up = db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?');
  for (const i of items) up.run(i.qty, i.product_id);
}

function orderItems(orderId) {
  return db.prepare('SELECT product_id, name, image, size, color, unit_price, qty, line_total FROM order_items WHERE order_id = ? ORDER BY id').all(orderId);
}

const publicUrlFor = (courierCode, consignment) => {
  if (!consignment) return null;
  const c = db.prepare('SELECT tracking_url FROM couriers WHERE code = ?').get(courierCode);
  return c && c.tracking_url ? c.tracking_url.replace('{id}', encodeURIComponent(consignment)) : null;
};

module.exports = { STAGES, STATUS_STAGE, getOrderByNo, mustOrder, addEvent, recalcPaymentStatus, restoreStock, orderItems, publicUrlFor, getSetting };
