'use strict';
const { db, now } = require('../db');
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
const guard = (fn) => async (ctx) => { ctx.admin = auth.requireAdmin(ctx.req); return fn(ctx); };

/* ---------- session ---------- */
r.post('/api/admin/login', async ({ req, res }) => {
  const ip = clientIp(req);
  const body = await readJson(req);
  const email = String(body.email || '').toLowerCase().slice(0, 120);
  enforceLimit(`login:${ip}`, 10, 15 * 60_000, 'Too many sign-in attempts. Try again in 15 minutes.');
  enforceLimit(`login:${email}`, 6, 15 * 60_000, 'Too many sign-in attempts. Try again in 15 minutes.');
  const a = auth.login(res, email, String(body.password || ''));
  if (!a) throw new HttpError(401, 'Wrong email or password');
  sendJson(res, 200, { email: a.email });
});
r.post('/api/admin/logout', async ({ req, res }) => { auth.logout(req, res); sendJson(res, 200, { ok: true }); });
r.get('/api/admin/me', guard(async ({ res, admin }) => sendJson(res, 200, { email: admin.email })));

/* ---------- dashboard ---------- */
r.get('/api/admin/dashboard', guard(async ({ res }) => {
  const t = now(), today = dayStart(t), yday = today - 86400_000;
  const live = "status NOT IN ('Cancelled','Returned')";
  const sum = (from, to) => db.prepare(`SELECT COALESCE(SUM(total),0) AS s, COUNT(*) AS n FROM orders WHERE ${live} AND created_at >= ? AND created_at < ?`).get(from, to);
  const td = sum(today, today + 86400_000), yd = sum(yday, today);
  const week = db.prepare(`SELECT COALESCE(AVG(total),0) AS a FROM orders WHERE ${live} AND created_at >= ?`).get(today - 6 * 86400_000).a;
  const chart = [];
  for (let i = 13; i >= 0; i--) {
    const from = today - i * 86400_000;
    chart.push([String(new Date(from + DHAKA_OFFSET).getUTCDate()), sum(from, from + 86400_000).s]);
  }
  const rows = db.prepare('SELECT order_no, customer_name, district, total, payment_method, payment_status, status, created_at FROM orders ORDER BY id DESC LIMIT 6').all();
  sendJson(res, 200, {
    todaySales: td.s, ordersToday: td.n, yesterdaySales: yd.s, yesterdayOrders: yd.n, avgOrder: Math.round(week),
    codWithCouriers: db.prepare("SELECT COALESCE(SUM(s.cod_amount),0) AS s FROM shipments s JOIN orders o ON o.id = s.order_id WHERE o.status = 'Shipped'").get().s,
    toConfirm: db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'Pending'").get().n,
    toVerify: db.prepare("SELECT COUNT(*) AS n FROM orders WHERE payment_status = 'verifying' AND status = 'Pending'").get().n,
    lowStock: db.prepare('SELECT id, name, stock FROM products WHERE active = 1 AND stock <= 10 ORDER BY stock LIMIT 5').all(),
    chart, recent: rows
  });
}));

/* ---------- orders ---------- */
const STATUSES = ['Pending', 'Confirmed', 'Packed', 'Shipped', 'Delivered', 'Cancelled', 'Returned'];
const likeEsc = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);

function listWhere(query) {
  const w = [], a = [];
  const st = query.get('status'); if (st && STATUSES.includes(st)) { w.push('o.status = ?'); a.push(st); }
  const pm = query.get('pay'); if (pm) { w.push('o.payment_method = ?'); a.push(pm.toLowerCase()); }
  const q = (query.get('q') || '').trim().slice(0, 60);
  if (q) { const l = `%${likeEsc(q)}%`; w.push("(o.order_no LIKE ? ESCAPE '\\' OR o.customer_name LIKE ? ESCAPE '\\' OR o.phone LIKE ? ESCAPE '\\' OR o.district LIKE ? ESCAPE '\\')"); a.push(l, l, l, l); }
  return { sql: w.length ? 'WHERE ' + w.join(' AND ') : '', args: a };
}
const ORDER_COLS = `o.order_no, o.customer_name, o.phone, o.district, o.total, o.payment_method, o.payment_status, o.status, o.created_at,
  (SELECT COALESCE(SUM(qty),0) FROM order_items WHERE order_id = o.id) AS items, c.name AS courier, s.consignment_id`;
const ORDER_FROM = 'FROM orders o LEFT JOIN shipments s ON s.order_id = o.id LEFT JOIN couriers c ON c.code = s.courier_code';

r.get('/api/admin/orders', guard(async ({ res, query }) => {
  const { sql, args } = listWhere(query);
  const limit = Math.min(200, Number(query.get('limit')) || 100), offset = Math.max(0, Number(query.get('offset')) || 0);
  const rows = db.prepare(`SELECT ${ORDER_COLS} ${ORDER_FROM} ${sql} ORDER BY o.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all().map((x) => [x.status, x.n]));
  sendJson(res, 200, { rows, counts, total: Object.values(counts).reduce((a, b) => a + b, 0) });
}));

r.get('/api/admin/orders.csv', guard(async ({ res, query }) => {
  const { sql, args } = listWhere(query);
  const rows = db.prepare(`SELECT ${ORDER_COLS} ${ORDER_FROM} ${sql} ORDER BY o.id DESC LIMIT 5000`).all(...args);
  // Neutralise spreadsheet formula injection (=, +, -, @) in customer-supplied text.
  const cell = (v) => { let s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
  const head = ['Order', 'Date', 'Customer', 'Phone', 'District', 'Items', 'Total', 'Payment', 'Payment status', 'Status', 'Courier', 'Consignment'];
  const lines = [head.join(',')].concat(rows.map((x) => [x.order_no, new Date(x.created_at).toISOString(), x.customer_name, x.phone, x.district, x.items, x.total, x.payment_method, x.payment_status, x.status, x.courier, x.consignment_id].map(cell).join(',')));
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="velora-orders.csv"', 'Cache-Control': 'no-store' });
  res.end('﻿' + lines.join('\r\n'));
}));

function orderDetail(o) {
  const stats = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS spent FROM orders WHERE phone = ? AND status NOT IN ('Cancelled','Returned')").get(o.phone);
  const s = tracking.getShipment(o.id);
  return {
    order: { orderNo: o.order_no, status: o.status, createdAt: o.created_at, name: o.customer_name, phone: o.phone, email: o.email, district: o.district, address: o.address,
      note: o.note, internalNote: o.internal_note, subtotal: o.subtotal, shipping: o.shipping, discount: o.discount, total: o.total, couponCode: o.coupon_code,
      paymentMethod: o.payment_method, paymentStatus: o.payment_status },
    nextStatuses: orders.TRANSITIONS[o.status] || [],
    items: core.orderItems(o.id),
    payments: db.prepare('SELECT id, kind, method, provider, amount, status, trx_id, gateway_tran_id, gateway_ref, note, created_at, updated_at FROM payments WHERE order_id = ? ORDER BY id DESC').all(o.id),
    shipment: s ? { courier: s.courier_code, courierName: s.courier_name, consignmentId: s.consignment_id, riderName: s.rider_name, riderPhone: s.rider_phone, eta: s.eta,
      weightKg: s.weight_kg, codAmount: s.cod_amount, subStatus: s.sub_status, trackingUrl: core.publicUrlFor(s.courier_code, s.consignment_id) } : null,
    events: db.prepare('SELECT status, title, detail, location, actor, is_public, created_at FROM order_events WHERE order_id = ? ORDER BY created_at DESC, id DESC').all(o.id),
    customerStats: stats,
    couriers: db.prepare('SELECT code, name FROM couriers WHERE active = 1 ORDER BY is_default DESC, name').all(),
    subStatuses: tracking.SUB_STATUSES
  };
}

r.get('/api/admin/orders/:no', guard(async ({ res, params }) => sendJson(res, 200, orderDetail(core.mustOrder(params.no)))));

r.post('/api/admin/orders/:no/status', guard(async ({ req, res, params, admin }) => {
  const b = await readJson(req);
  const o = core.mustOrder(params.no);
  const next = str(b.status, { field: 'Status', max: 20 });
  orders.changeStatus(o, next, { actor: admin.email, note: str(b.note, { field: 'Note', max: 300, required: false }) || null });
  sendJson(res, 200, orderDetail(core.mustOrder(params.no)));
}));
r.post('/api/admin/orders/:no/shipment', guard(async ({ req, res, params, admin }) => {
  tracking.assignShipment(core.mustOrder(params.no), await readJson(req), admin.email);
  sendJson(res, 200, orderDetail(core.mustOrder(params.no)));
}));
r.post('/api/admin/orders/:no/events', guard(async ({ req, res, params, admin }) => {
  tracking.addTrackingEvent(core.mustOrder(params.no), await readJson(req), admin.email);
  sendJson(res, 200, orderDetail(core.mustOrder(params.no)));
}));
r.post('/api/admin/orders/:no/note', guard(async ({ req, res, params }) => {
  const b = await readJson(req);
  const o = core.mustOrder(params.no);
  db.prepare('UPDATE orders SET internal_note = ?, updated_at = ? WHERE id = ?').run(str(b.note, { field: 'Note', max: 1000, required: false }) || null, now(), o.id);
  sendJson(res, 200, orderDetail(core.mustOrder(params.no)));
}));
r.post('/api/admin/orders/:no/payment', guard(async ({ req, res, params, admin }) => {
  const b = await readJson(req);
  payments.adminPaymentAction(core.mustOrder(params.no), str(b.action, { field: 'Action', max: 20 }), b, admin.email);
  sendJson(res, 200, orderDetail(core.mustOrder(params.no)));
}));

/* ---------- payments ---------- */
r.get('/api/admin/payments', guard(async ({ res, query }) => {
  const w = [], a = [];
  const m = query.get('method'); if (m) { w.push('p.method = ?'); a.push(m.toLowerCase()); }
  const s = query.get('status'); if (s) { w.push('p.status = ?'); a.push(s.toLowerCase()); }
  const q = (query.get('q') || '').trim().slice(0, 60);
  if (q) { const l = `%${likeEsc(q)}%`; w.push("(o.order_no LIKE ? ESCAPE '\\' OR p.trx_id LIKE ? ESCAPE '\\' OR o.customer_name LIKE ? ESCAPE '\\' OR p.gateway_tran_id LIKE ? ESCAPE '\\')"); a.push(l, l, l, l); }
  const rows = db.prepare(`SELECT p.id, p.kind, p.method, p.provider, p.amount, p.status, p.trx_id, p.gateway_tran_id, p.note, p.created_at, o.order_no, o.customer_name, o.status AS order_status
    FROM payments p JOIN orders o ON o.id = p.order_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY p.id DESC LIMIT 300`).all(...a);
  const t = now(), monthStart = new Date(t + DHAKA_OFFSET); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  const from = monthStart.getTime() - DHAKA_OFFSET;
  const one = (sql, ...args) => db.prepare(sql).get(...args).s;
  sendJson(res, 200, {
    rows,
    stats: {
      collected: one("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE kind='charge' AND status='paid' AND updated_at >= ?", from),
      digital: one("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE kind='charge' AND status='paid' AND method != 'cod' AND updated_at >= ?", from),
      codDue: one("SELECT COALESCE(SUM(p.amount),0) AS s FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.kind='charge' AND p.method='cod' AND p.status='pending' AND o.status NOT IN ('Cancelled','Returned')"),
      refunded: one("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE kind='refund' AND status='refunded'"),
      toVerify: one("SELECT COUNT(*) AS s FROM payments WHERE status='verifying'")
    }
  });
}));

/* ---------- tracking board ---------- */
r.get('/api/admin/tracking', guard(async ({ res }) => {
  const rows = db.prepare(`SELECT o.order_no, o.customer_name, o.district, o.status, o.created_at, o.payment_method, c.name AS courier, s.consignment_id, s.sub_status, s.eta, s.cod_amount
    FROM orders o LEFT JOIN shipments s ON s.order_id = o.id LEFT JOIN couriers c ON c.code = s.courier_code
    WHERE o.status IN ('Packed','Shipped','Delivered','Returned') ORDER BY o.id DESC LIMIT 300`).all();
  sendJson(res, 200, { rows });
}));

/* ---------- coupons ---------- */
r.get('/api/admin/coupons', guard(async ({ res }) => sendJson(res, 200, { rows: db.prepare('SELECT * FROM coupons ORDER BY rowid DESC').all(), now: now() })));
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
  try { db.prepare('INSERT INTO coupons (code,type,value,min_subtotal,usage_limit,expires_at) VALUES (?,?,?,?,?,?)').run(code, type, value, min, limit, exp); }
  catch (e) { if (/UNIQUE|PRIMARY/.test(String(e.message))) throw bad('That code already exists.'); throw e; }
  sendJson(res, 201, { ok: true });
}));
r.patch('/api/admin/coupons/:code', guard(async ({ req, res, params }) => {
  const b = await readJson(req);
  db.prepare('UPDATE coupons SET active = ? WHERE code = ?').run(b.active ? 1 : 0, params.code.toUpperCase());
  sendJson(res, 200, { ok: true });
}));

module.exports = r;
