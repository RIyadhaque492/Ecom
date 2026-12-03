'use strict';
const db = require('../db');
const { Router, bad, HttpError, readJson, readForm, sendJson, sendHtml, redirect, enforceLimit, clientIp, baseUrl } = require('../lib/http');
const { str, safeEqual } = require('../lib/validate');
const config = require('../config');
const gateways = require('../gateways');
const cart = require('../services/cart');
const orders = require('../services/orders');
const payments = require('../services/payments');
const tracking = require('../services/tracking');

const r = new Router();
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- public config ---------- */
r.get('/api/config', async ({ res }) => {
  sendJson(res, 200, {
    currency: '৳', freeOver: await db.getNum('free_over'), shipDhaka: await db.getNum('ship_dhaka'), shipOther: await db.getNum('ship_other'),
    wallets: { bkash: await db.getSetting('bkash_number'), nagad: await db.getSetting('nagad_number') },
    cardEnabled: !!gateways.active(), districts: db.catalog.districts, sizes: cart.SIZES
  });
});

/* ---------- cart ---------- */
const cartView = async (cid, district) => cart.publicQuote(await cart.quote(db, cid, district));

r.get('/api/cart', async ({ req, res, query }) => {
  const cid = await cart.cartId(req, res, false);
  sendJson(res, 200, await cartView(cid, query.get('district') || null));
});
r.post('/api/cart/items', async ({ req, res }) => {
  const body = await readJson(req);
  const cid = await cart.cartId(req, res, true);
  await cart.addItem(cid, body);
  sendJson(res, 200, await cartView(cid));
});
r.post('/api/cart/merge', async ({ req, res }) => {
  const body = await readJson(req);
  const cid = await cart.cartId(req, res, true);
  await cart.mergeLegacy(cid, body.items);
  sendJson(res, 200, await cartView(cid));
});
r.patch('/api/cart/items/:id', async ({ req, res, params }) => {
  const body = await readJson(req);
  const cid = await cart.cartId(req, res, false);
  if (!cid) throw new HttpError(404, 'Your bag is empty');
  await cart.setQty(cid, Number(params.id), body.qty);
  sendJson(res, 200, await cartView(cid));
});
r.delete('/api/cart/items/:id', async ({ req, res, params }) => {
  const cid = await cart.cartId(req, res, false);
  if (cid) await cart.removeItem(cid, Number(params.id));
  sendJson(res, 200, await cartView(cid));
});
r.post('/api/cart/coupon', async ({ req, res }) => {
  const body = await readJson(req);
  const cid = await cart.cartId(req, res, true);
  await cart.setCoupon(cid, body.code);
  sendJson(res, 200, await cartView(cid));
});
r.delete('/api/cart/coupon', async ({ req, res }) => {
  const cid = await cart.cartId(req, res, false);
  if (cid) await cart.clearCoupon(cid);
  sendJson(res, 200, await cartView(cid));
});

/* ---------- checkout ---------- */
r.post('/api/checkout', async ({ req, res }) => {
  enforceLimit('checkout:' + clientIp(req), 10, 10 * 60_000, 'Too many orders from this connection. Please wait a few minutes.');
  const body = await readJson(req);
  const cid = await cart.cartId(req, res, false);
  if (!cid) throw bad('Your bag is empty.');
  const order = await orders.createOrder(cid, body);
  const out = {
    orderNo: order.order_no, token: order.access_token, total: order.total,
    payment: { method: order.payment_method, status: order.payment_status }, redirectUrl: null, paymentError: null
  };
  if (order.payment_method === 'card') {
    try { out.redirectUrl = (await payments.startCardPayment(order, baseUrl(req))).redirectUrl; }
    catch (e) {
      // The order exists; the customer can retry from the confirmation page.
      out.paymentError = e instanceof HttpError ? e.message : 'We could not open the payment page. You can try again from your order page.';
      if (!(e instanceof HttpError)) console.error('card init failed', e);
    }
  }
  sendJson(res, 201, out);
});

/* ---------- order lookup (secret link token OR phone) ---------- */
r.get('/api/orders/:no', async ({ req, res, params, query }) => {
  enforceLimit('lookup:' + clientIp(req), 40, 10 * 60_000);
  sendJson(res, 200, await orders.summary(await orders.authorizeCustomer(params.no, { token: query.get('t') })));
});
r.post('/api/orders/:no/pay', async ({ req, res, params }) => {
  enforceLimit('lookup:' + clientIp(req), 40, 10 * 60_000);
  const body = await readJson(req);
  const o = await orders.authorizeCustomer(params.no, { token: body.token });
  const out = await payments.startCardPayment(o, baseUrl(req));
  sendJson(res, 200, { redirectUrl: out.redirectUrl });
});
r.post('/api/orders/:no/trx', async ({ req, res, params }) => {
  enforceLimit('lookup:' + clientIp(req), 40, 10 * 60_000);
  const body = await readJson(req);
  const o = await orders.authorizeCustomer(params.no, { token: body.token });
  sendJson(res, 200, await orders.summary(await payments.resubmitTrx(o, body.trxId)));
});

/* ---------- public tracking ---------- */
r.post('/api/track', async ({ req, res }) => {
  enforceLimit('track:' + clientIp(req), 30, 10 * 60_000);
  const body = await readJson(req);
  const o = await orders.authorizeCustomer(str(body.orderNo, { field: 'Order number', max: 20 }), { token: body.token, phone: body.phone });
  sendJson(res, 200, await tracking.publicTracking(o));
});

/* ---------- courier webhook ---------- */
r.post('/api/webhooks/courier', async ({ req, res }) => {
  if (!config.courierWebhookSecret) throw new HttpError(404, 'Not found');
  if (!safeEqual(req.headers['x-webhook-secret'] || '', config.courierWebhookSecret)) throw new HttpError(401, 'Bad secret');
  sendJson(res, 200, await tracking.courierWebhook(await readJson(req)));
});

/* ---------- SSLCommerz callbacks (called by the gateway/browser, so no JSON/CSRF rules; we re-verify with the gateway) ---------- */
async function sslczReturn(req, res, kind) {
  const f = await readForm(req);
  const sslcz = gateways.sslcommerz;
  const tranId = String(f.tran_id || '');
  let order = null;
  try {
    if (kind === 'success' || kind === 'ipn') {
      if (!sslcz.configured() || !f.val_id) throw new Error('no val_id');
      const v = await sslcz.validate(String(f.val_id));
      const p = await db.one('SELECT * FROM payments WHERE gateway_tran_id = $1', [v.tranId || tranId]);
      const good = v.valid && p && v.tranId === p.gateway_tran_id && v.currency === 'BDT';
      order = await payments.settleCard(p ? p.gateway_tran_id : tranId, { ok: !!good, amount: v.amount, ref: v.ref, note: good ? null : 'Gateway validation failed' });
    } else {
      order = await payments.settleCard(tranId, { ok: false, note: kind === 'cancel' ? 'Cancelled by customer' : 'Payment failed' });
    }
  } catch (e) { console.error('sslcommerz callback error', e.message); }
  if (kind === 'ipn') { res.writeHead(200); return res.end('OK'); }
  if (!order) return redirect(res, '/track-order.html');
  redirect(res, `/order-success.html?o=${encodeURIComponent(order.order_no)}&t=${encodeURIComponent(order.access_token)}`);
}
for (const kind of ['success', 'fail', 'cancel', 'ipn']) {
  r.add('POST', `/api/payments/sslcommerz/${kind}`, ({ req, res }) => sslczReturn(req, res, kind));
  r.add('GET', `/api/payments/sslcommerz/${kind}`, ({ req, res }) => (kind === 'ipn' ? sendJson(res, 405, { error: 'POST only' }) : redirect(res, '/track-order.html')));
}

/* ---------- mock card page (development only) ---------- */
if (config.payments.mock && !gateways.sslcommerz.configured()) {
  console.warn('  [!] PAYMENT_MOCK is on: the fake card page is available. Do not use this setting in production.');
  const page = (p, o) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Test payment</title>
<body style="font-family:system-ui;max-width:420px;margin:60px auto;padding:0 16px"><h1 style="font-size:22px">Test payment page</h1>
<p style="background:#fff3cd;padding:10px;border-radius:8px">Development mode only. No card details are collected here.</p>
<p>Order <b>${esc(o.order_no)}</b><br>Amount <b>৳${p.amount.toLocaleString('en-US')}</b></p>
<form method="post" action="/pay/mock/${encodeURIComponent(p.gateway_tran_id)}"><button name="result" value="success" style="padding:12px 18px;font-size:16px">Simulate successful payment</button>
<button name="result" value="fail" style="padding:12px 18px;font-size:16px;margin-left:8px">Simulate failure</button></form></body>`;
  r.get('/pay/mock/:tran', async ({ res, params }) => {
    const p = await db.one("SELECT * FROM payments WHERE gateway_tran_id = $1 AND status = 'pending'", [params.tran]);
    if (!p) throw new HttpError(404, 'Payment not found or already completed');
    sendHtml(res, 200, page(p, await db.one('SELECT * FROM orders WHERE id = $1', [p.order_id])));
  });
  r.post('/pay/mock/:tran', async ({ req, res, params }) => {
    const f = await readForm(req);
    const p = await db.one('SELECT * FROM payments WHERE gateway_tran_id = $1', [params.tran]);
    if (!p) throw new HttpError(404, 'Payment not found');
    const o = await payments.settleCard(params.tran, { ok: f.result === 'success', amount: p.amount, ref: 'MOCK-' + Date.now(), note: f.result === 'success' ? 'Mock gateway' : 'Mock failure' });
    redirect(res, `/order-success.html?o=${encodeURIComponent(o.order_no)}&t=${encodeURIComponent(o.access_token)}`);
  });
}

module.exports = r;
