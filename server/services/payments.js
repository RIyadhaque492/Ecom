'use strict';
const { db, tx, now } = require('../db');
const { bad, HttpError } = require('../lib/http');
const { str, int } = require('../lib/validate');
const core = require('./core');
const orders = require('./orders');
const gateways = require('../gateways');

const label = (m) => ({ cod: 'Cash on Delivery', bkash: 'bKash', nagad: 'Nagad', card: 'Card' }[m] || m);

/* ---------- card (hosted gateway) ---------- */
async function startCardPayment(order, base) {
  if (order.payment_method !== 'card') throw bad('This order is not a card order.');
  if (order.status !== 'Pending' || order.payment_status === 'paid') throw bad('This order does not need a payment.');
  const gw = gateways.active();
  if (!gw) throw new HttpError(503, 'Card payments are not available right now. Please choose bKash, Nagad or Cash on Delivery.');

  const payment = tx(() => {
    const last = db.prepare("SELECT * FROM payments WHERE order_id = ? AND kind = 'charge' ORDER BY id DESC LIMIT 1").get(order.id);
    const t = now();
    const n = db.prepare("SELECT COUNT(*) AS n FROM payments WHERE order_id = ? AND kind = 'charge'").get(order.id).n;
    const tranId = `${order.order_no}-${n + (last && last.gateway_tran_id ? 1 : 0)}`;
    if (last && last.status === 'pending' && !last.gateway_tran_id) {
      db.prepare('UPDATE payments SET gateway_tran_id = ?, provider = ?, updated_at = ? WHERE id = ?').run(tranId, gw.name, t, last.id);
      return db.prepare('SELECT * FROM payments WHERE id = ?').get(last.id);
    }
    // supersede an abandoned attempt, then open a fresh one (every attempt has its own tran id)
    db.prepare("UPDATE payments SET status = 'failed', note = 'Superseded by a new attempt', updated_at = ? WHERE order_id = ? AND kind = 'charge' AND status = 'pending'").run(t, order.id);
    const id = db.prepare("INSERT INTO payments (order_id,kind,method,provider,amount,status,gateway_tran_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(order.id, 'charge', 'card', gw.name, order.total, 'pending', tranId, t, t).lastInsertRowid;
    core.recalcPaymentStatus(order.id);
    return db.prepare('SELECT * FROM payments WHERE id = ?').get(id);
  });

  const { redirectUrl } = await gw.init({ order, payment, base, items: core.orderItems(order.id) });
  return { redirectUrl, tranId: payment.gateway_tran_id };
}

/** Idempotent: only a 'pending' attempt can change. Amount is checked against what WE stored, never the browser's claim. */
function settleCard(tranId, { ok, amount, ref = null, note = null }) {
  return tx(() => {
    const p = db.prepare("SELECT * FROM payments WHERE gateway_tran_id = ? AND kind = 'charge'").get(tranId);
    if (!p) return null;
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(p.order_id);
    if (p.status !== 'pending') return order; // already settled (IPN + browser redirect both arrive)
    const t = now();
    if (ok && Number(amount) !== p.amount) { ok = false; note = `Amount mismatch (paid ${amount}, expected ${p.amount})`; }
    if (ok) {
      db.prepare("UPDATE payments SET status = 'paid', gateway_ref = ?, note = ?, updated_at = ? WHERE id = ?").run(ref, note, t, p.id);
      core.addEvent(order.id, { title: `Card payment received (৳${p.amount.toLocaleString('en-US')})`, actor: 'gateway' });
    } else {
      db.prepare("UPDATE payments SET status = 'failed', gateway_ref = ?, note = ?, updated_at = ? WHERE id = ?").run(ref, note || 'Payment failed or cancelled', t, p.id);
      core.addEvent(order.id, { title: 'Card payment was not completed', detail: note, actor: 'gateway', isPublic: false });
    }
    core.recalcPaymentStatus(order.id);
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
  });
}

/* ---------- bKash / Nagad manual (send-money + TrxID) ---------- */
function resubmitTrx(order, trxId) {
  if (!orders.WALLETS.includes(order.payment_method) || order.payment_status !== 'failed' || order.status !== 'Pending')
    throw bad('A new transaction ID cannot be added to this order.');
  const trx = orders.normTrx(trxId);
  return tx(() => {
    if (db.prepare("SELECT 1 FROM payments WHERE method = ? AND trx_id = ? AND status NOT IN ('rejected','failed')").get(order.payment_method, trx))
      throw bad('This transaction ID has already been used on another order.');
    const t = now();
    db.prepare("INSERT INTO payments (order_id,kind,method,provider,amount,status,trx_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(order.id, 'charge', order.payment_method, 'wallet', order.total, 'verifying', trx, t, t);
    core.addEvent(order.id, { title: `New payment submitted (${label(order.payment_method)} ${trx})`, actor: 'customer' });
    core.recalcPaymentStatus(order.id);
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
  });
}

/* ---------- admin actions ---------- */
function adminPaymentAction(order, action, body, actor) {
  return tx(() => {
    const t = now();
    const pending = db.prepare("SELECT * FROM payments WHERE order_id = ? AND kind = 'charge' AND status IN ('verifying','pending') ORDER BY id DESC LIMIT 1").get(order.id);
    if (action === 'verify' || action === 'mark_paid') {
      if (!pending) throw bad('There is no payment waiting on this order.');
      if (action === 'verify' && pending.status !== 'verifying') throw bad('Only wallet payments waiting for verification can be verified.');
      if (pending.method === 'card' && action === 'mark_paid') throw bad('Card payments are confirmed by the gateway, not by hand.');
      db.prepare("UPDATE payments SET status = 'paid', note = ?, updated_at = ? WHERE id = ?").run(action === 'verify' ? 'Verified by admin' : 'Marked paid by admin', t, pending.id);
      core.addEvent(order.id, { title: `Payment confirmed${pending.trx_id ? ` (${label(pending.method)} ${pending.trx_id})` : ''}`, actor });
    } else if (action === 'reject') {
      if (!pending || pending.status !== 'verifying') throw bad('There is no wallet payment waiting for verification.');
      const reason = str(body.reason, { field: 'Reason', max: 200, required: false }) || 'Transaction could not be verified';
      db.prepare("UPDATE payments SET status = 'rejected', note = ?, updated_at = ? WHERE id = ?").run(reason, t, pending.id);
      core.addEvent(order.id, { title: 'Payment could not be verified', detail: `${reason}. Please submit the correct transaction ID.`, actor });
    } else if (action === 'refund') {
      const paid = db.prepare("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE order_id = ? AND kind = 'charge' AND status = 'paid'").get(order.id).s;
      const done = db.prepare("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE order_id = ? AND kind = 'refund' AND status = 'refunded'").get(order.id).s;
      if (!paid) throw bad('Nothing has been paid on this order yet.');
      const amount = int(body.amount, { min: 1, max: paid - done, field: 'Refund amount' });
      const reason = str(body.reason, { field: 'Reason', max: 200, required: false });
      const last = db.prepare("SELECT method FROM payments WHERE order_id = ? AND kind = 'charge' AND status = 'paid' ORDER BY id DESC").get(order.id);
      db.prepare("INSERT INTO payments (order_id,kind,method,provider,amount,status,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(order.id, 'refund', last.method, 'manual', amount, 'refunded', reason || null, t, t);
      core.addEvent(order.id, { title: `Refund of ৳${amount.toLocaleString('en-US')} recorded`, detail: reason, actor, isPublic: false });
    } else throw bad('Unknown payment action');
    core.recalcPaymentStatus(order.id);
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
  });
}

module.exports = { label, startCardPayment, settleCard, resubmitTrx, adminPaymentAction };
