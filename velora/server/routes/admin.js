'use strict';
const db = require('../db');
const { Router, bad, HttpError, readJson, sendJson, enforceLimit, clientIp } = require('../lib/http');
const { str, int } = require('../lib/validate');
const auth = require('../lib/auth');
const core = require('../services/core');
const orders = require('../services/orders');
const payments = require('../services/payments');
const tracking = require('../services/tracking');

const r = new Router();
const DHAKA_OFFSET = 6 * 3600_000;
const dayStart = (t) => Math.floor((t + DHAKA_OFFSET) / 86400_000) * 86400_000 - DHAKA_OFFSET;
const guard = (fn) => async (ctx) => { ctx.admin = await auth.requireAdmin(ctx.req); return fn(ctx); };
const likeEsc = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);

/** Builds "WHERE a = $1 AND b = $2" with correctly numbered placeholders (works on PostgreSQL and SQLite). */
function Where() {
  const parts = [], args = [];
  return {
    args,
    add(cond, ...vals) { let c = cond; for (const v of vals) { args.push(v); c = c.replace('?', '$' + args.length); } parts.push(c); },
    sql: () => (parts.length ? 'WHERE ' + parts.join(' AND ') : ''),
    next: () => '$' + (args.length + 1)
  };
}

/* ---------- session ---------- */
r.post('/api/admin/login', async ({ req, res }) => {
  const ip = clientIp(req);
  const body = await readJson(req);
  const email = String(body.email || '').toLowerCase().slice(0, 120);
  enforceLimit(`login:${ip}`, 10, 15 * 60_000, 'Too many sign-in attempts. Try again in 15 minutes.');
  enforceLimit(`login:${email}`, 6, 15 * 60_000, 'Too many sign-in attempts. Try again in 15 minutes.');
  const a = await auth.login(req, res, email, String(body.password || ''));
  if (!a) throw new HttpError(401, 'Wrong email or password');
  sendJson(res, 200, { email: a.email });
});
r.post('/api/admin/logout', async ({ req, res }) => { await auth.logout(req, res); sendJson(res, 200, { ok: true }); });
r.get('/api/admin/me', guard(async ({ res, admin }) => sendJson(res, 200, { email: admin.email })));

/* ---------- dashboard ---------- */
r.get('/api/admin/dashboard', guard(async ({ res }) => {
  const t = db.now(), today = dayStart(t), yday = today - 86400_000;
  const live = "status NOT IN ('Cancelled','Returned')";
  const sum = (from, to) => db.one(`SELECT COALESCE(SUM(total),0) AS s, COUNT(*) AS n FROM orders WHERE ${live} AND created_at >= $1 AND created_at < $2`, [from, to]);
  const td = await sum(today, today + 86400_000), yd = await sum(yday, today);
  const week = (await db.one(`SELECT COALESCE(AVG(total),0) AS a FROM orders WHERE ${live} AND created_at >= $1`, [today - 6 * 86400_000])).a;
  const chart = [];
  for (let i = 13; i >= 0; i--) {
    const from = today - i * 86400_000;
    chart.push([String(new Date(from + DHAKA_OFFSET).getUTCDate()), (await sum(from, from + 86400_000)).s]);
  }
  sendJson(res, 200, {
    todaySales: td.s, ordersToday: td.n, yesterdaySales: yd.s, yesterdayOrders: yd.n, avgOrder: Math.round(week),
    codWithCouriers: (await db.one("SELECT COALESCE(SUM(s.cod_amount),0) AS s FROM shipments s JOIN orders o ON o.id = s.order_id WHERE o.status = 'Shipped'")).s,
    toConfirm: (await db.one("SELECT COUNT(*) AS n FROM orders WHERE status = 'Pending'")).n,
    toVerify: (await db.one("SELECT COUNT(*) AS n FROM orders WHERE payment_status = 'verifying' AND status = 'Pending'")).n,
    lowStock: await db.all('SELECT id, name, stock FROM products WHERE active = 1 AND stock <= 10 ORDER BY stock LIMIT 5'),
    chart, recent: await db.all('SELECT order_no, customer_name, district, total, payment_method, payment_status, status, created_at FROM orders ORDER BY id DESC LIMIT 6')
  });
}));

/* ---------- orders ---------- */
const STATUSES = ['Pending', 'Confirmed', 'Packed', 'Shipped', 'Delivered', 'Cancelled', 'Returned'];
const ORDER_COLS = `o.order_no, o.customer_name, o.phone, o.district, o.total, o.payment_method, o.payment_status, o.status, o.created_at,
  (SELECT COALESCE(SUM(qty),0) FROM order_items WHERE order_id = o.id) AS items, c.name AS courier, s.consignment_id`;
const ORDER_FROM = 'FROM orders o LEFT JOIN shipments s ON s.order_id = o.id LEFT JOIN couriers c ON c.code = s.courier_code';

function orderFilter(query) {
  const w = Where();
  const st = query.get('status'); if (st && STATUSES.includes(st)) w.add('o.status = ?', st);
  const pm = query.get('pay'); if (pm) w.add('o.payment_method = ?', pm.toLowerCase());
  const q = (query.get('q') || '').trim().slice(0, 60);
  if (q) { const l = `%${likeEsc(q)}%`; w.add(`(o.order_no ${db.like} ? ESCAPE '\\' OR o.customer_name ${db.like} ? ESCAPE '\\' OR o.phone ${db.like} ? ESCAPE '\\' OR o.district ${db.like} ? ESCAPE '\\')`, l, l, l, l); }
  return w;
}

r.get('/api/admin/orders', guard(async ({ res, query }) => {
  const w = orderFilter(query);
  const limit = Math.min(200, Number(query.get('limit')) || 100), offset = Math.max(0, Number(query.get('offset')) || 0);
  const lim = w.next(); w.args.push(limit); const off = w.next(); w.args.push(offset);
  const rows = await db.all(`SELECT ${ORDER_COLS} ${ORDER_FROM} ${w.sql()} ORDER BY o.id DESC LIMIT ${lim} OFFSET ${off}`, w.args);
  const counts = Object.fromEntries((await db.all('SELECT status, COUNT(*) AS n FROM orders GROUP BY status')).map((x) => [x.status, x.n]));
  sendJson(res, 200, { rows, counts, total: Object.values(counts).reduce((a, b) => a + b, 0) });
}));

r.get('/api/admin/orders.csv', guard(async ({ res, query }) => {
  const w = orderFilter(query);
  const rows = await db.all(`SELECT ${ORDER_COLS} ${ORDER_FROM} ${w.sql()} ORDER BY o.id DESC LIMIT 5000`, w.args);
  // Neutralise spreadsheet formula injection (=, +, -, @) in customer-supplied text.
  const cell = (v) => { let s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
  const head = ['Order', 'Date', 'Customer', 'Phone', 'District', 'Items', 'Total', 'Payment', 'Payment status', 'Status', 'Courier', 'Consignment'];
  const lines = [head.join(',')].concat(rows.map((x) => [x.order_no, new Date(x.created_at).toISOString(), x.customer_name, x.phone, x.district, x.items, x.total, x.payment_method, x.payment_status, x.status, x.courier, x.consignment_id].map(cell).join(',')));
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="velora-orders.csv"', 'Cache-Control': 'no-store' });
  res.end('﻿' + lines.join('\r\n'));
}));

async function orderDetail(o) {
  const stats = await db.one("SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS spent FROM orders WHERE phone = $1 AND status NOT IN ('Cancelled','Returned')", [o.phone]);
  const s = await tracking.getShipment(db, o.id);
  return {
    order: { orderNo: o.order_no, status: o.status, createdAt: o.created_at, name: o.customer_name, phone: o.phone, email: o.email, district: o.district, address: o.address,
      note: o.note, internalNote: o.internal_note, subtotal: o.subtotal, shipping: o.shipping, discount: o.discount, total: o.total, couponCode: o.coupon_code,
      paymentMethod: o.payment_method, paymentStatus: o.payment_status },
    nextStatuses: orders.TRANSITIONS[o.status] || [],
    items: await core.orderItems(db, o.id),
    payments: await db.all('SELECT id, kind, method, provider, amount, status, trx_id, gateway_tran_id, gateway_ref, note, created_at, updated_at FROM payments WHERE order_id = $1 ORDER BY id DESC', [o.id]),
    shipment: s ? { courier: s.courier_code, courierName: s.courier_name, consignmentId: s.consignment_id, riderName: s.rider_name, riderPhone: s.rider_phone, eta: s.eta,
      weightKg: s.weight_kg, codAmount: s.cod_amount, subStatus: s.sub_status, trackingUrl: await core.publicUrlFor(db, s.courier_code, s.consignment_id) } : null,
    events: await db.all('SELECT status, title, detail, location, actor, is_public, created_at FROM order_events WHERE order_id = $1 ORDER BY created_at DESC, id DESC', [o.id]),
    customerStats: stats,
    couriers: await db.all('SELECT code, name FROM couriers WHERE active = 1 ORDER BY is_default DESC, name'),
    subStatuses: tracking.SUB_STATUSES
  };
}
const detailFor = async (no) => orderDetail(await core.mustOrder(db, no));

r.get('/api/admin/orders/:no', guard(async ({ res, params }) => sendJson(res, 200, await detailFor(params.no))));
r.post('/api/admin/orders/:no/status', guard(async ({ req, res, params, admin }) => {
  const b = await readJson(req);
  const o = await core.mustOrder(db, params.no);
  await orders.changeStatus(o, str(b.status, { field: 'Status', max: 20 }), { actor: admin.email, note: str(b.note, { field: 'Note', max: 300, required: false }) || null });
  sendJson(res, 200, await detailFor(params.no));
}));
r.post('/api/admin/orders/:no/shipment', guard(async ({ req, res, params, admin }) => {
  await tracking.assignShipment(await core.mustOrder(db, params.no), await readJson(req), admin.email);
  sendJson(res, 200, await detailFor(params.no));
}));
r.post('/api/admin/orders/:no/events', guard(async ({ req, res, params, admin }) => {
  await tracking.addTrackingEvent(await core.mustOrder(db, params.no), await readJson(req), admin.email);
  sendJson(res, 200, await detailFor(params.no));
}));
r.post('/api/admin/orders/:no/note', guard(async ({ req, res, params }) => {
  const b = await readJson(req);
  const o = await core.mustOrder(db, params.no);
  await db.run('UPDATE orders SET internal_note = $1, updated_at = $2 WHERE id = $3', [str(b.note, { field: 'Note', max: 1000, required: false }) || null, db.now(), o.id]);
  sendJson(res, 200, await detailFor(params.no));
}));
r.post('/api/admin/orders/:no/payment', guard(async ({ req, res, params, admin }) => {
  const b = await readJson(req);
  await payments.adminPaymentAction(await core.mustOrder(db, params.no), str(b.action, { field: 'Action', max: 20 }), b, admin.email);
  sendJson(res, 200, await detailFor(params.no));
}));

/* ---------- payments ---------- */
r.get('/api/admin/payments', guard(async ({ res, query }) => {
  const w = Where();
  const m = query.get('method'); if (m) w.add('p.method = ?', m.toLowerCase());
  const s = query.get('status'); if (s) w.add('p.status = ?', s.toLowerCase());
  const q = (query.get('q') || '').trim().slice(0, 60);
  if (q) { const l = `%${likeEsc(q)}%`; w.add(`(o.order_no ${db.like} ? ESCAPE '\\' OR p.trx_id ${db.like} ? ESCAPE '\\' OR o.customer_name ${db.like} ? ESCAPE '\\' OR p.gateway_tran_id ${db.like} ? ESCAPE '\\')`, l, l, l, l); }
  const rows = await db.all(`SELECT p.id, p.kind, p.method, p.provider, p.amount, p.status, p.trx_id, p.gateway_tran_id, p.note, p.created_at, o.order_no, o.customer_name, o.status AS order_status
    FROM payments p JOIN orders o ON o.id = p.order_id ${w.sql()} ORDER BY p.id DESC LIMIT 300`, w.args);
  const monthStart = new Date(db.now() + DHAKA_OFFSET); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  const from = monthStart.getTime() - DHAKA_OFFSET;
  const one = async (sql, ...args) => (await db.one(sql, args)).s;
  sendJson(res, 200, {
    rows,
    stats: {
      collected: await one("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE kind='charge' AND status='paid' AND updated_at >= $1", from),
      digital: await one("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE kind='charge' AND status='paid' AND method != 'cod' AND updated_at >= $1", from),
      codDue: await one("SELECT COALESCE(SUM(p.amount),0) AS s FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.kind='charge' AND p.method='cod' AND p.status='pending' AND o.status NOT IN ('Cancelled','Returned')"),
      refunded: await one("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE kind='refund' AND status='refunded'"),
      toVerify: await one("SELECT COUNT(*) AS s FROM payments WHERE status='verifying'")
    }
  });
}));

/* ---------- tracking board ---------- */
r.get('/api/admin/tracking', guard(async ({ res }) => {
  sendJson(res, 200, { rows: await db.all(`SELECT o.order_no, o.customer_name, o.district, o.status, o.created_at, o.payment_method, c.name AS courier, s.consignment_id, s.sub_status, s.eta, s.cod_amount
    FROM orders o LEFT JOIN shipments s ON s.order_id = o.id LEFT JOIN couriers c ON c.code = s.courier_code
    WHERE o.status IN ('Packed','Shipped','Delivered','Returned') ORDER BY o.id DESC LIMIT 300`) });
}));

/* ---------- coupons ---------- */
r.get('/api/admin/coupons', guard(async ({ res }) => sendJson(res, 200, { rows: await db.all('SELECT * FROM coupons ORDER BY created_at DESC, code'), now: db.now() })));
r.post('/api/admin/coupons', guard(async ({ req, res }) => {
  const b = await readJson(req);
  const code = str(b.code, { field: 'Code', max: 30 }).toUpperCase();
  if (!/^[A-Z0-9_-]{3,30}$/.test(code)) throw bad('Use 3-30 letters, numbers, - or _ for the code.');
  const type = ['percent', 'fixed', 'freeship'].includes(b.type) ? b.type : null;
  if (!type) throw bad('Choose a coupon type.');
  const value = type === 'freeship' ? 0 : int(b.value, { min: 1, max: type === 'percent' ? 100 : 100000, field: 'Value' });
  const min = b.minSubtotal === '' || b.minSubtotal == null ? 0 : int(b.minSubtotal, { min: 0, max: 1000000, field: 'Minimum order' });
  const limit = b.usageLimit === '' || b.usageLimit == null ? null : int(b.usageLimit, { min: 1, max: 1000000, field: 'Usage limit' });
  const exp = b.expiresAt ? Date.parse(b.expiresAt + 'T23:59:59+06:00') : null;
  if (b.expiresAt && Number.isNaN(exp)) throw bad('Invalid expiry date');
  try { await db.run('INSERT INTO coupons (code,type,value,min_subtotal,usage_limit,expires_at,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [code, type, value, min, limit, exp, db.now()]); }
  catch (e) { if (db.isUnique(e)) throw bad('That code already exists.'); throw e; }
  sendJson(res, 201, { ok: true });
}));
r.patch('/api/admin/coupons/:code', guard(async ({ req, res, params }) => {
  const b = await readJson(req);
  await db.run('UPDATE coupons SET active = $1 WHERE code = $2', [b.active ? 1 : 0, params.code.toUpperCase()]);
  sendJson(res, 200, { ok: true });
}));

module.exports = r;
