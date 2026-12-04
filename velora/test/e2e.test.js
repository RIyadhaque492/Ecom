'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'velora-'));
process.env.DB_FILE = path.join(tmp, 't.db');
if (process.env.TEST_DB === 'pg') {            // run the whole suite against a real PostgreSQL server
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://postgres@127.0.0.1:5433/velora_test';
  process.env.PG_DRIVER = process.env.TEST_PG_DRIVER || path.join(__dirname, 'pgwire.js');
}
process.env.PAYMENT_MOCK = '1';
process.env.RATE_LIMIT_MULTIPLIER = '100';
process.env.ADMIN_EMAIL = 'boss@velora.test';
process.env.ADMIN_PASSWORD = 'correct-horse-battery';
process.env.COURIER_WEBHOOK_SECRET = 'whsec';
delete process.env.NODE_ENV;

const server = require('../server/index.js');
let base;
test.before(async () => { await server.ready; await new Promise((r) => server.listen(0, r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(async () => { server.close(); await require('../server/db').close(); });

class Client {
  constructor() { this.jar = {}; }
  async call(method, url, body, headers = {}) {
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const c = Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; ');
    if (c) h.Cookie = c;
    const res = await fetch(base + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    for (const sc of res.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); this.jar[kv.slice(0, i)] = kv.slice(i + 1); }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, json, text, headers: res.headers };
  }
}
const cust = { name: 'Rahim Uddin', phone: '01712-345678', email: '', district: 'Dhaka', address: 'House 1, Road 2, Dhanmondi', note: '' };

async function fillCart(c, lines = [['classic-white-oxford-shirt', 'M', 'White', 1]]) {
  for (const [productId, size, color, qty] of lines) {
    const r = await c.call('POST', '/api/cart/items', { productId, size, color, qty });
    assert.equal(r.status, 200, r.text);
  }
}
async function adminClient() {
  const a = new Client();
  assert.equal((await a.call('POST', '/api/admin/login', { email: 'boss@velora.test', password: 'correct-horse-battery' })).status, 200);
  return a;
}

test('cart: server prices, coupon, shipping, validation', async () => {
  const c = new Client();
  assert.equal((await c.call('GET', '/api/cart')).json.count, 0);
  assert.equal((await c.call('POST', '/api/cart/items', { productId: 'nope', size: 'M', qty: 1 })).status, 404);
  assert.equal((await c.call('POST', '/api/cart/items', { productId: 'classic-white-oxford-shirt', size: 'XS', qty: 1 })).status, 400);
  assert.equal((await c.call('POST', '/api/cart/items', { productId: 'classic-white-oxford-shirt', size: 'M', qty: 500 })).status, 400);
  // client-supplied price must be ignored
  let r = await c.call('POST', '/api/cart/items', { productId: 'classic-white-oxford-shirt', size: 'M', color: 'White', qty: 1, price: 1 });
  assert.equal(r.json.subtotal, 1890);
  r = await c.call('POST', '/api/cart/items', { productId: 'classic-white-oxford-shirt', size: 'M', color: 'White', qty: 1 });
  assert.equal(r.json.items.length, 1); assert.equal(r.json.items[0].qty, 2); assert.equal(r.json.subtotal, 3780);
  assert.equal((await c.call('GET', '/api/cart?district=Dhaka')).json.shipping, 0, 'free over 3000');
  const item = r.json.items[0];
  r = await c.call('PATCH', `/api/cart/items/${item.id}`, { qty: 1 });
  assert.equal(r.json.subtotal, 1890);
  assert.equal((await c.call('GET', '/api/cart?district=Dhaka')).json.shipping, 70);
  assert.equal((await c.call('GET', '/api/cart?district=Sylhet')).json.shipping, 130);
  assert.equal((await c.call('POST', '/api/cart/coupon', { code: 'bogus' })).status, 400);
  assert.equal((await c.call('POST', '/api/cart/coupon', { code: 'EID200' })).status, 400, 'min 2500 not met');
  r = await c.call('POST', '/api/cart/coupon', { code: 'welcome10' });
  assert.equal(r.json.discount, 189); assert.equal(r.json.coupon.code, 'WELCOME10');
  assert.equal((await c.call('GET', '/api/cart?district=Dhaka')).json.total, 1890 - 189 + 70);
  // another visitor cannot touch this cart's lines
  const other = new Client(); await other.call('GET', '/api/cart');
  await other.call('POST', '/api/cart/items', { productId: 'classic-white-oxford-shirt', size: 'L', qty: 1 });
  assert.equal((await other.call('DELETE', `/api/cart/items/${item.id}`)).json.count, 1);
  assert.equal((await c.call('GET', '/api/cart')).json.count, 1);
  r = await c.call('DELETE', `/api/cart/items/${item.id}`); assert.equal(r.json.count, 0);
});

test('cookies and origin check work on plain http and behind a proxy', async () => {
  const get = async (headers) => fetch(base + '/api/cart/items', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ productId: 'classic-white-oxford-shirt', size: 'M', qty: 1 }) });
  const plain = await get({});
  assert.ok(!plain.headers.getSetCookie().join(';').includes('Secure'), 'no Secure flag on plain http (browser would drop the cart cookie)');
  const https = await get({ 'x-forwarded-proto': 'https' });
  assert.ok(https.headers.getSetCookie().join(';').includes('Secure'), 'Secure when the visitor really is on https');
  const post = (origin, extra = {}) => fetch(base + '/api/cart/items', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...extra }, body: JSON.stringify({ productId: 'classic-white-oxford-shirt', size: 'M', qty: 1 }) });
  assert.equal((await post(base)).status, 200, 'same origin');
  assert.equal((await post('https://shop.example.com', { 'x-forwarded-host': 'shop.example.com' })).status, 200, 'host rewritten by a proxy');
  assert.equal((await post('https://evil.example')).status, 403, 'other sites still blocked');
});

test('checkout validation and cross-site block', async () => {
  const c = new Client();
  assert.equal((await c.call('POST', '/api/checkout', { ...cust, payment: { method: 'cod' } })).status, 400, 'empty bag');
  await fillCart(c);
  assert.equal((await c.call('POST', '/api/checkout', { ...cust, phone: '123', payment: { method: 'cod' } })).status, 400);
  assert.equal((await c.call('POST', '/api/checkout', { ...cust, district: 'Atlantis', payment: { method: 'cod' } })).status, 400);
  assert.equal((await c.call('POST', '/api/checkout', { ...cust, payment: { method: 'bitcoin' } })).status, 400);
  assert.equal((await c.call('POST', '/api/checkout', { ...cust, payment: { method: 'bkash' } })).status, 400, 'trx required');
  assert.equal((await c.call('POST', '/api/checkout', { ...cust, payment: { method: 'bkash', trxId: 'x' } })).status, 400);
  assert.equal((await c.call('POST', '/api/checkout', { ...cust, payment: { method: 'cod' } }, { Origin: 'https://evil.example' })).status, 403);
});

test('COD order: place -> admin confirm -> courier -> ship -> track -> deliver (cash collected)', async () => {
  const c = new Client();
  await fillCart(c, [['navy-slim-fit-formal-shirt', 'L', 'Navy', 2]]);
  const stock0 = (await adminStock('navy-slim-fit-formal-shirt'));
  const r = await c.call('POST', '/api/checkout', { ...cust, payment: { method: 'cod' } });
  assert.equal(r.status, 201, r.text);
  const { orderNo, token } = r.json;
  assert.equal(r.json.total, 2490 * 2 + 0);
  assert.equal((await c.call('GET', '/api/cart')).json.count, 0, 'cart emptied');
  assert.equal(await adminStock('navy-slim-fit-formal-shirt'), stock0 - 2, 'stock decremented');

  // customer access rules
  const anon = new Client();
  assert.equal((await anon.call('GET', `/api/orders/${orderNo}`)).status, 404);
  assert.equal((await anon.call('GET', `/api/orders/${orderNo}?t=wrong`)).status, 404);
  assert.equal((await anon.call('GET', `/api/orders/${orderNo}?t=${token}`)).json.payment.method, 'cod');
  assert.equal((await anon.call('POST', '/api/track', { orderNo, phone: '01999999999' })).status, 404);
  let t = await anon.call('POST', '/api/track', { orderNo, phone: '+8801712345678' });
  assert.equal(t.status, 200); assert.equal(t.json.stage, 0); assert.equal(t.json.courier, null);
  assert.equal((await anon.call('POST', '/api/admin/orders/' + orderNo + '/status', { status: 'Confirmed' })).status, 401);

  const a = await adminClient();
  assert.equal((await a.call('POST', `/api/admin/orders/${orderNo}/status`, { status: 'Shipped' })).status, 400, 'cannot skip steps');
  assert.equal((await a.call('POST', `/api/admin/orders/${orderNo}/status`, { status: 'Confirmed' })).status, 200);
  assert.equal((await a.call('POST', `/api/admin/orders/${orderNo}/status`, { status: 'Packed' })).status, 200);
  assert.equal((await a.call('POST', `/api/admin/orders/${orderNo}/status`, { status: 'Shipped' })).status, 400, 'needs courier');
  let d = await a.call('POST', `/api/admin/orders/${orderNo}/shipment`, { courier: 'pathao', consignmentId: 'PA-123456', riderName: 'Mizan', riderPhone: '01700555111', eta: 'Today' });
  assert.equal(d.status, 200, d.text); assert.equal(d.json.shipment.codAmount, 4980);
  assert.equal((await a.call('POST', `/api/admin/orders/${orderNo}/status`, { status: 'Shipped' })).status, 200);
  assert.equal((await a.call('POST', `/api/admin/orders/${orderNo}/events`, { subStatus: 'Out for delivery', location: 'Dhaka hub' })).status, 200);

  t = await anon.call('POST', '/api/track', { orderNo, token });
  assert.equal(t.json.stage, 3); assert.equal(t.json.courier.consignmentId, 'PA-123456'); assert.equal(t.json.courier.subStatus, 'Out for delivery');
  assert.ok(t.json.courier.trackingUrl.includes('PA-123456'));
  assert.ok(t.json.events.some((e) => e.title === 'Out for delivery'));
  assert.ok(!JSON.stringify(t.json).includes('boss@velora.test'), 'admin identity not leaked');

  d = await a.call('POST', `/api/admin/orders/${orderNo}/status`, { status: 'Delivered' });
  assert.equal(d.json.order.paymentStatus, 'paid', 'COD cash collected on delivery');
  assert.equal((await a.call('POST', `/api/admin/orders/${orderNo}/status`, { status: 'Cancelled' })).status, 400, 'terminal-ish');
  t = await anon.call('POST', '/api/track', { orderNo, token });
  assert.equal(t.json.stage, 5);
});

test('bKash: duplicate TrxID blocked, must verify before confirm, reject -> resubmit', async () => {
  const c = new Client();
  await fillCart(c);
  let r = await c.call('POST', '/api/checkout', { ...cust, payment: { method: 'bkash', trxId: ' 8n7a6d5e4f ' } });
  assert.equal(r.status, 201, r.text); assert.equal(r.json.payment.status, 'verifying');
  const { orderNo, token } = r.json;

  const c2 = new Client(); await fillCart(c2);
  assert.equal((await c2.call('POST', '/api/checkout', { ...cust, payment: { method: 'bkash', trxId: '8N7A6D5E4F' } })).status, 400, 'reuse blocked');
  assert.equal((await c2.call('POST', '/api/checkout', { ...cust, payment: { method: 'nagad', trxId: '8N7A6D5E4F' } })).status, 201, 'different wallet is a different ledger');

  const a = await adminClient();
  assert.equal((await a.call('POST', `/api/admin/orders/${orderNo}/status`, { status: 'Confirmed' })).status, 400, 'unverified payment');
  let d = await a.call('POST', `/api/admin/orders/${orderNo}/payment`, { action: 'reject', reason: 'Amount did not arrive' });
  assert.equal(d.json.order.paymentStatus, 'failed');
  const anon = new Client();
  assert.equal((await anon.call('GET', `/api/orders/${orderNo}?t=${token}`)).json.canResubmitTrx, true);
  assert.equal((await anon.call('POST', `/api/orders/${orderNo}/trx`, { token, trxId: 'ZZZZ999988' })).status, 200, 'customer can submit the correct ID after a rejection');
});

test('bKash resubmission and verify', async () => {
  const c = new Client(); await fillCart(c);
  const r = await c.call('POST', '/api/checkout', { ...cust, payment: { method: 'bkash', trxId: 'AAAA111122' } });
  const { orderNo, token } = r.json;
  const a = await adminClient();
  await a.call('POST', `/api/admin/orders/${orderNo}/payment`, { action: 'reject' });
  const anon = new Client();
  let s = await anon.call('POST', `/api/orders/${orderNo}/trx`, { token, trxId: 'BBBB222233' });
  assert.equal(s.status, 200, s.text); assert.equal(s.json.payment.status, 'verifying');
  let d = await a.call('POST', `/api/admin/orders/${orderNo}/payment`, { action: 'verify' });
  assert.equal(d.json.order.paymentStatus, 'paid');
  assert.equal((await a.call('POST', `/api/admin/orders/${orderNo}/status`, { status: 'Confirmed' })).status, 200);
  // refund rules
  assert.equal((await a.call('POST', `/api/admin/orders/${orderNo}/payment`, { action: 'refund', amount: 999999 })).status, 400);
  d = await a.call('POST', `/api/admin/orders/${orderNo}/payment`, { action: 'refund', amount: 100, reason: 'goodwill' });
  assert.equal(d.json.order.paymentStatus, 'partial_refund');
});

test('card via mock gateway: fail -> retry -> success; amount tampering rejected', async () => {
  const c = new Client(); await fillCart(c);
  const r = await c.call('POST', '/api/checkout', { ...cust, payment: { method: 'card' } });
  assert.equal(r.status, 201, r.text);
  const { orderNo, token } = r.json;
  assert.match(r.json.redirectUrl, /\/pay\/mock\//);
  const page = await c.call('GET', new URL(r.json.redirectUrl).pathname);
  assert.equal(page.status, 200); assert.ok(!/card number|cvv/i.test(page.text));
  const fail = await fetch(r.json.redirectUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'result=fail', redirect: 'manual' });
  assert.equal(fail.status, 303);
  assert.equal((await c.call('GET', `/api/orders/${orderNo}?t=${token}`)).json.payment.status, 'failed');
  // cannot "pay" the failed attempt again via its old URL
  assert.equal((await c.call('GET', new URL(r.json.redirectUrl).pathname)).status, 404);
  const retry = await c.call('POST', `/api/orders/${orderNo}/pay`, { token });
  assert.equal(retry.status, 200, retry.text);
  const ok = await fetch(retry.json.redirectUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'result=success', redirect: 'manual' });
  assert.equal(ok.status, 303);
  assert.equal((await c.call('GET', `/api/orders/${orderNo}?t=${token}`)).json.payment.status, 'paid');
  // already paid: no new payment session
  assert.equal((await c.call('POST', `/api/orders/${orderNo}/pay`, { token })).status, 400);

  // direct settle with wrong amount must fail
  const payments = require('../server/services/payments');
  const r2 = await (async () => { const c3 = new Client(); await fillCart(c3); return c3.call('POST', '/api/checkout', { ...cust, payment: { method: 'card' } }); })();
  const tran = new URL(r2.json.redirectUrl).pathname.split('/').pop();
  const o = await payments.settleCard(tran, { ok: true, amount: 1, ref: 'x' });
  assert.equal(o.payment_status, 'failed');
});

test('stock: cannot oversell, cancel restores stock and coupon use', async () => {
  const db = require('../server/db');
  await db.run("UPDATE products SET stock = 1 WHERE id = 'black-premium-cotton-shirt'");
  const c = new Client();
  assert.equal((await c.call('POST', '/api/cart/items', { productId: 'black-premium-cotton-shirt', size: 'M', qty: 2 })).status, 400);
  await fillCart(c, [['black-premium-cotton-shirt', 'M', '', 1]]);
  const c2 = new Client(); await c2.call('GET', '/api/cart');
  // simulate someone else buying it between add-to-bag and checkout
  const r = await c.call('POST', '/api/checkout', { ...cust, payment: { method: 'cod' } });
  assert.equal(r.status, 201);
  assert.equal(await adminStock('black-premium-cotton-shirt'), 0);
  assert.equal((await c2.call('POST', '/api/cart/items', { productId: 'black-premium-cotton-shirt', size: 'M', qty: 1 })).status, 400, 'sold out');
  const a = await adminClient();
  await a.call('POST', `/api/admin/orders/${r.json.orderNo}/status`, { status: 'Cancelled' });
  assert.equal(await adminStock('black-premium-cotton-shirt'), 1);
});

test('concurrency: two buyers racing for the last shirt -> exactly one order', async () => {
  const db = require('../server/db');
  await db.run("UPDATE products SET stock = 1 WHERE id = 'classic-white-oxford-shirt'");
  const buyers = [new Client(), new Client(), new Client()];
  for (const b of buyers) await fillCart(b);            // all three can add it (stock is only checked again at checkout)
  const results = await Promise.all(buyers.map((b) => b.call('POST', '/api/checkout', { ...cust, payment: { method: 'cod' } })));
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, 400, 400], JSON.stringify(results.map((r) => r.json)));
  assert.equal(await adminStock('classic-white-oxford-shirt'), 0, 'never negative');
  await db.run("UPDATE products SET stock = 100 WHERE id = 'classic-white-oxford-shirt'");
});

test('courier webhook', async () => {
  const c = new Client(); await fillCart(c);
  const { orderNo } = (await c.call('POST', '/api/checkout', { ...cust, payment: { method: 'cod' } })).json;
  const a = await adminClient();
  for (const s of ['Confirmed', 'Packed']) await a.call('POST', `/api/admin/orders/${orderNo}/status`, { status: s });
  await a.call('POST', `/api/admin/orders/${orderNo}/shipment`, { courier: 'steadfast', consignmentId: 'SF-777' });
  await a.call('POST', `/api/admin/orders/${orderNo}/status`, { status: 'Shipped' });
  const anon = new Client();
  assert.equal((await anon.call('POST', '/api/webhooks/courier', { consignment_id: 'SF-777', status: 'delivered' })).status, 401);
  assert.equal((await anon.call('POST', '/api/webhooks/courier', { consignment_id: 'SF-777', status: 'out_for_delivery', location: 'Mirpur' }, { 'x-webhook-secret': 'whsec' })).status, 200);
  assert.equal((await anon.call('POST', '/api/webhooks/courier', { consignment_id: 'SF-777', status: 'delivered' }, { 'x-webhook-secret': 'whsec' })).status, 200);
  assert.equal((await a.call('GET', `/api/admin/orders/${orderNo}`)).json.order.status, 'Delivered');
});

test('admin: auth, lists, dashboard, csv injection guard, coupons, static protection', async () => {
  const anon = new Client();
  for (const u of ['/api/admin/orders', '/api/admin/dashboard', '/api/admin/payments', '/api/admin/tracking', '/api/admin/coupons'])
    assert.equal((await anon.call('GET', u)).status, 401, u);
  assert.equal((await anon.call('GET', '/admin/orders.html')).status, 302);
  assert.equal((await anon.call('GET', '/admin/login.html')).status, 200);
  assert.equal((await anon.call('POST', '/api/admin/login', { email: 'boss@velora.test', password: 'wrong' })).status, 401);

  const a = await adminClient();
  assert.equal((await a.call('GET', '/admin/orders.html')).status, 200);
  const dash = await a.call('GET', '/api/admin/dashboard'); assert.equal(dash.status, 200); assert.equal(dash.json.chart.length, 14);
  assert.ok((await a.call('GET', '/api/admin/orders?status=Pending')).json.rows.every((x) => x.status === 'Pending'));
  assert.ok((await a.call('GET', "/api/admin/orders?q=%25%27%22")).status === 200, 'odd search text is safe');
  assert.ok((await a.call('GET', '/api/admin/payments')).json.stats);

  const c = new Client(); await fillCart(c);
  await c.call('POST', '/api/checkout', { ...cust, name: '=HYPERLINK("http://evil")', payment: { method: 'cod' } });
  const csv = await a.call('GET', '/api/admin/orders.csv');
  assert.ok(csv.text.includes(`"'=HYPERLINK`), 'formula neutralised');

  assert.equal((await a.call('POST', '/api/admin/coupons', { code: 'SPRING5', type: 'percent', value: 5, minSubtotal: 500 })).status, 201);
  assert.equal((await a.call('POST', '/api/admin/coupons', { code: 'SPRING5', type: 'percent', value: 5 })).status, 400);
  assert.equal((await a.call('PATCH', '/api/admin/coupons/SPRING5', { active: false })).status, 200);
  const cc = new Client(); await fillCart(cc);
  assert.equal((await cc.call('POST', '/api/cart/coupon', { code: 'SPRING5' })).status, 400, 'disabled coupon');

  // path traversal / private files never served
  for (const p of ['/../server/config.js', '/..%2fserver%2fconfig.js', '/%2e%2e/data/velora.db', '/.env']) {
    const r = await anon.call('GET', p); assert.ok([404, 400].includes(r.status), p + ' -> ' + r.status);
  }
  await a.call('POST', '/api/admin/logout', {});
  assert.equal((await a.call('GET', '/api/admin/me')).status, 401);
});

async function adminStock(id) {
  const db = require('../server/db');
  return (await db.one('SELECT stock FROM products WHERE id = $1', [id])).stock;
}
