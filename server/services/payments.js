'use strict';
const db = require('../db');
const { bad, HttpError } = require('../lib/http');
const { str, int } = require('../lib/validate');
const core = require('./core');
const orders = require('./orders');
const gateways = require('../gateways');

const label = (m) => ({ cod: 'Cash on Delivery', bkash: 'bKash', nagad: 'Nagad', card: 'Card' }[m] || m);
const TRX_USED = 'This transaction ID has already been used on another order.';

/* ---------- card (hosted gateway) ---------- */
async function startCardPayment(order, base) {
  if (order.payment_method !== 'card') throw bad('This order is not a card order.');
  if (order.status !== 'Pending' || order.payment_status === 'paid') throw bad('This order does not need a payment.');
  const gw = gateways.active();
  if (!gw) throw new HttpError(503, 'Card payments are not available right now. Please choose bKash, Nagad or Cash on Delivery.');

  const payment = await db.tx(async (t) => {
    await core.lockOrder(t, order.id);
    const last = await t.one("SELECT * FROM payments WHERE order_id = $1 AND kind = 'charge' ORDER BY id DESC LIMIT 1", [order.id]);
    const ts = db.now();
    const n = (await t.one("SELECT COUNT(*) AS n FROM payments WHERE order_id = $1 AND kind = 'charge'", [order.id])).n;
    const tranId = `${order.order_no}-${n + (last && last.gateway_tran_id ? 1 : 0)}`;
    if (last && last.status === 'pending' && !last.gateway_tran_id) {
      await t.run('UPDATE payments SET gateway_tran_id = $1, provider = $2, updated_at = $3 WHERE id = $4', [tranId, gw.name, ts, last.id]);
      return t.one('SELECT * FROM payments WHERE id = $1', [last.id]);
    }
    // supersede an abandoned attempt, then open a fresh one (every attempt has its own tran id)
    await t.run("UPDATE payments SET status = 'failed', note = 'Superseded by a new attempt', updated_at = $1 WHERE order_id = $2 AND kind = 'charge' AND status = 'pending'", [ts, order.id]);
    const row = await t.one("INSERT INTO payments (order_id,kind,method,provider,amount,status,gateway_tran_id,created_at,updated_at) VALUES ($1,'charge','card',$2,$3,'pending',$4,$5,$6) RETURNING id",
      [order.id, gw.name, order.total, tranId, ts, ts]);
    await core.recalcPaymentStatus(t, order.id);
    return t.one('SELECT * FROM payments WHERE id = $1', [row.id]);
  });

  const { redirectUrl } = await gw.init({ order, payment, base, items: await core.orderItems(db, order.id) });
  return { redirectUrl, tranId: payment.gateway_tran_id };
}

/** Idempotent: only a 'pending' attempt can change. Amount is checked against what WE stored, never the browser's claim. */
function settleCard(tranId, { ok, amount, ref = null, note = null }) {
  return db.tx(async (t) => {
    const p = await t.one("SELECT * FROM payments WHERE gateway_tran_id = $1 AND kind = 'charge'" + db.forUpdate, [tranId]);
    if (!p) return null;
    const order = await core.lockOrder(t, p.order_id);
    if (p.status !== 'pending') return order; // already settled (IPN + browser redirect both arrive)
    const ts = db.now();
    if (ok && Number(amount) !== p.amount) { ok = false; note = `Amount mismatch (paid ${amount}, expected ${p.amount})`; }
    if (ok) {
      await t.run("UPDATE payments SET status = 'paid', gateway_ref = $1, note = $2, updated_at = $3 WHERE id = $4", [ref, note, ts, p.id]);
      await core.addEvent(t, order.id, { title: `Card payment received (৳${p.amount.toLocaleString('en-US')})`, actor: 'gateway' });
    } else {
      await t.run("UPDATE payments SET status = 'failed', gateway_ref = $1, note = $2, updated_at = $3 WHERE id = $4", [ref, note || 'Payment failed or cancelled', ts, p.id]);
      await core.addEvent(t, order.id, { title: 'Card payment was not completed', detail: note, actor: 'gateway', isPublic: false });
    }
    await core.recalcPaymentStatus(t, order.id);
    return t.one('SELECT * FROM orders WHERE id = $1', [order.id]);
  });
}

/* ---------- bKash / Nagad manual (send-money + TrxID) ---------- */
async function resubmitTrx(order, trxId) {
  if (!orders.WALLETS.includes(order.payment_method) || order.payment_status !== 'failed' || order.status !== 'Pending')
    throw bad('A new transaction ID cannot be added to this order.');
  const trx = orders.normTrx(trxId);
  return db.tx(async (t) => {
    const cur = await core.lockOrder(t, order.id);
    if (cur.payment_status !== 'failed') throw bad('A new transaction ID cannot be added to this order.');
    if (await t.one("SELECT 1 AS x FROM payments WHERE method = $1 AND trx_id = $2 AND status NOT IN ('rejected','failed')", [order.payment_method, trx])) throw bad(TRX_USED);
    const ts = db.now();
    try {
      await t.run("INSERT INTO payments (order_id,kind,method,provider,amount,status,trx_id,created_at,updated_at) VALUES ($1,'charge',$2,'wallet',$3,'verifying',$4,$5,$6)",
        [order.id, order.payment_method, order.total, trx, ts, ts]);
    } catch (e) { if (db.isUnique(e)) throw bad(TRX_USED); throw e; }
    await core.addEvent(t, order.id, { title: `New payment submitted (${label(order.payment_method)} ${trx})`, actor: 'customer' });
    await core.recalcPaymentStatus(t, order.id);
    return t.one('SELECT * FROM orders WHERE id = $1', [order.id]);
  });
}

/* ---------- admin actions ---------- */
function adminPaymentAction(order, action, body, actor) {
  return db.tx(async (t) => {
    await core.lockOrder(t, order.id);
    const ts = db.now();
    const pending = await t.one("SELECT * FROM payments WHERE order_id = $1 AND kind = 'charge' AND status IN ('verifying','pending') ORDER BY id DESC LIMIT 1", [order.id]);
    if (action === 'verify' || action === 'mark_paid') {
      if (!pending) throw bad('There is no payment waiting on this order.');
      if (action === 'verify' && pending.status !== 'verifying') throw bad('Only wallet payments waiting for verification can be verified.');
      if (pending.method === 'card' && action === 'mark_paid') throw bad('Card payments are confirmed by the gateway, not by hand.');
      await t.run("UPDATE payments SET status = 'paid', note = $1, updated_at = $2 WHERE id = $3", [action === 'verify' ? 'Verified by admin' : 'Marked paid by admin', ts, pending.id]);
      await core.addEvent(t, order.id, { title: `Payment confirmed${pending.trx_id ? ` (${label(pending.method)} ${pending.trx_id})` : ''}`, actor });
    } else if (action === 'reject') {
      if (!pending || pending.status !== 'verifying') throw bad('There is no wallet payment waiting for verification.');
      const reason = str(body.reason, { field: 'Reason', max: 200, required: false }) || 'Transaction could not be verified';
      await t.run("UPDATE payments SET status = 'rejected', note = $1, updated_at = $2 WHERE id = $3", [reason, ts, pending.id]);
      await core.addEvent(t, order.id, { title: 'Payment could not be verified', detail: `${reason}. Please submit the correct transaction ID.`, actor });
    } else if (action === 'refund') {
      const paid = (await t.one("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE order_id = $1 AND kind = 'charge' AND status = 'paid'", [order.id])).s;
      const done = (await t.one("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE order_id = $1 AND kind = 'refund' AND status = 'refunded'", [order.id])).s;
      if (!paid) throw bad('Nothing has been paid on this order yet.');
      if (paid - done < 1) throw bad('This order has already been fully refunded.');
      const amount = int(body.amount, { min: 1, max: paid - done, field: 'Refund amount' });
      const reason = str(body.reason, { field: 'Reason', max: 200, required: false });
      const last = await t.one("SELECT method FROM payments WHERE order_id = $1 AND kind = 'charge' AND status = 'paid' ORDER BY id DESC LIMIT 1", [order.id]);
      await t.run("INSERT INTO payments (order_id,kind,method,provider,amount,status,note,created_at,updated_at) VALUES ($1,'refund',$2,'manual',$3,'refunded',$4,$5,$6)",
        [order.id, last.method, amount, reason || null, ts, ts]);
      await core.addEvent(t, order.id, { title: `Refund of ৳${amount.toLocaleString('en-US')} recorded`, detail: reason, actor, isPublic: false });
    } else throw bad('Unknown payment action');
    await core.recalcPaymentStatus(t, order.id);
    return t.one('SELECT * FROM orders WHERE id = $1', [order.id]);
  });
}

module.exports = { label, startCardPayment, settleCard, resubmitTrx, adminPaymentAction };
