/* Velora admin — live pages (dashboard, orders, order detail, tracking, payments, coupons). Talks to /api/admin/*. */
(function () {
  'use strict';
  var app = document.getElementById('app');
  var page = app ? app.dataset.page : '';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var tk = function (n) { return '৳' + Number(n || 0).toLocaleString('en-US'); };
  var when = function (t) { return new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }); };
  var day = function (t) { return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };
  var PAYNAME = { cod: 'COD', bkash: 'bKash', nagad: 'Nagad', card: 'Card' };

  /* ---------- toast + api ---------- */
  var tEl, tT;
  function toast(m, bad) {
    if (!tEl) { tEl = document.createElement('div'); tEl.className = 'toast'; tEl.setAttribute('role', 'status'); document.body.appendChild(tEl); }
    tEl.textContent = m; tEl.style.background = bad ? '#b42318' : ''; tEl.classList.add('show');
    clearTimeout(tT); tT = setTimeout(function () { tEl.classList.remove('show'); }, bad ? 4500 : 2600);
  }
  function api(path, method, body) {
    var o = { method: method || 'GET', credentials: 'same-origin', headers: {} };
    if (body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
    return fetch('/api/admin' + path, o).then(function (r) {
      if (r.status === 401 && page !== 'login') { location.href = 'login.html'; throw new Error('Signed out'); }
      return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || 'Request failed'); return j; });
    });
  }
  var fail = function (e) { if (e.message !== 'Signed out') toast(e.message, true); };

  /* ---------- badges ---------- */
  var badge = function (cls, txt) { return '<span class="badge ' + cls + '">' + esc(txt) + '</span>'; };
  var statusBadge = function (s) { return badge({ Pending: 'b-warn', Confirmed: 'b-info', Packed: 'b-info', Shipped: 'b-info', Delivered: 'b-ok', Cancelled: 'b-bad', Returned: 'b-bad' }[s] || 'b-mute', s); };
  var payBadge = function (s) { return badge({ paid: 'b-ok', unpaid: 'b-warn', verifying: 'b-warn', failed: 'b-bad', rejected: 'b-bad', pending: 'b-warn', refunded: 'b-mute', partial_refund: 'b-mute' }[s] || 'b-mute', { unpaid: 'Unpaid', paid: 'Paid', verifying: 'Verify', failed: 'Failed', rejected: 'Rejected', pending: 'Pending', refunded: 'Refunded', partial_refund: 'Part refund' }[s] || s); };
  var ordLink = function (no) { return '<a class="name" href="order-view.html?o=' + encodeURIComponent(no) + '">' + esc(no) + '</a>'; };

  function debounce(fn, ms) { var t; return function () { var a = arguments; clearTimeout(t); t = setTimeout(function () { fn.apply(null, a); }, ms); }; }

  /* ---------- logout ---------- */
  document.addEventListener('click', function (e) {
    var l = e.target.closest('[data-logout]'); if (!l) return;
    e.preventDefault(); api('/logout', 'POST', {}).then(function () { location.href = 'login.html'; }, function () { location.href = 'login.html'; });
  });

  /* ---------- login ---------- */
  if (page === 'login') {
    var lf = $('#loginForm'), le = $('#loginErr');
    lf.addEventListener('submit', function (e) {
      e.preventDefault(); le.hidden = true;
      api('/login', 'POST', { email: lf.email.value, password: lf.password.value }).then(function () { location.href = 'dashboard.html'; }, function (er) { le.textContent = er.message; le.hidden = false; });
    });
    return;
  }
  if (!app) return;

  /* ---------- dashboard ---------- */
  function chart(data) {
    var W = 700, H = 240, pad = { l: 52, r: 12, t: 12, b: 28 }, max = Math.max.apply(null, data.map(function (x) { return x[1]; }).concat([1])) * 1.15;
    var bw = (W - pad.l - pad.r) / data.length, svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="chart" role="img" aria-label="Sales for the last 14 days" preserveAspectRatio="none">';
    for (var g = 0; g <= 4; g++) { var y = pad.t + (H - pad.t - pad.b) * g / 4; svg += '<line x1="' + pad.l + '" x2="' + (W - pad.r) + '" y1="' + y + '" y2="' + y + '" stroke="#e3e6ec"/><text x="' + (pad.l - 8) + '" y="' + (y + 4) + '" text-anchor="end" font-size="11" fill="#6b7280">' + Math.round(max * (1 - g / 4) / 1000) + 'k</text>'; }
    data.forEach(function (x, i) { var h = (H - pad.t - pad.b) * x[1] / max, bx = pad.l + i * bw + bw * 0.2; svg += '<rect x="' + bx + '" y="' + (H - pad.b - h) + '" width="' + bw * 0.6 + '" height="' + h + '" rx="4" fill="' + (i === data.length - 1 ? '#b4532a' : '#1b2a4a') + '"><title>' + esc(tk(x[1])) + '</title></rect><text x="' + (bx + bw * 0.3) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="11" fill="#6b7280">' + esc(x[0]) + '</text>'; });
    return svg + '</svg>';
  }
  function delta(now, prev, unit) {
    if (!prev) return '<div class="delta muted">' + (now ? 'First sales vs yesterday' : 'No sales yet') + '</div>';
    var p = Math.round((now - prev) / prev * 100); return '<div class="delta ' + (p >= 0 ? 'up' : 'down') + '">' + (p >= 0 ? '▲ ' : '▼ ') + Math.abs(p) + '% vs yesterday</div>';
  }
  function dashboard() {
    api('/dashboard').then(function (d) {
      app.innerHTML = '<div class="page-head"><div><h1>Dashboard</h1><p>Welcome back — here is what is happening in your store.</p></div><div class="page-actions"><a class="btn" href="orders.html">Orders</a></div></div>' +
        '<div class="grid-4"><div class="card stat"><div class="lbl">Today’s sales</div><div class="val">' + tk(d.todaySales) + '</div>' + delta(d.todaySales, d.yesterdaySales) + '</div>' +
        '<div class="card stat"><div class="lbl">Orders today</div><div class="val">' + d.ordersToday + '</div><div class="delta muted">' + d.yesterdayOrders + ' yesterday</div></div>' +
        '<div class="card stat"><div class="lbl">COD with couriers</div><div class="val">' + tk(d.codWithCouriers) + '</div><div class="delta muted">Cash to collect on delivery</div></div>' +
        '<div class="card stat"><div class="lbl">Avg. order (7 days)</div><div class="val">' + tk(d.avgOrder) + '</div></div></div>' +
        '<div class="cols-2-1"><div><section class="card"><div class="head"><h2>Sales — last 14 days</h2></div>' + chart(d.chart) + '</section>' +
        '<section class="card flush"><div class="head"><h2>Recent orders</h2><a class="btn btn-sm" href="orders.html">View all</a></div><div class="table-wrap"><table class="table stack"><thead><tr><th>Order</th><th>Customer</th><th>Total</th><th>Payment</th><th>Status</th></tr></thead><tbody>' +
        (d.recent.map(function (o) { return '<tr><td class="first" data-label="Order">' + ordLink(o.order_no) + '<small>' + when(o.created_at) + '</small></td><td data-label="Customer">' + esc(o.customer_name) + '<small>' + esc(o.district) + '</small></td><td data-label="Total">' + tk(o.total) + '</td><td data-label="Payment">' + PAYNAME[o.payment_method] + ' ' + payBadge(o.payment_status) + '</td><td data-label="Status">' + statusBadge(o.status) + '</td></tr>'; }).join('') || '<tr><td colspan="5" class="muted">No orders yet.</td></tr>') +
        '</tbody></table></div></section></div><div><section class="card"><h2>Needs your attention</h2><ul class="check-list">' +
        '<li class="' + (d.toConfirm ? '' : 'done') + '"><span class="tick"></span><span><a href="orders.html?status=Pending">' + d.toConfirm + ' order(s) waiting to be confirmed</a></span></li>' +
        '<li class="' + (d.toVerify ? '' : 'done') + '"><span class="tick"></span><span><a href="payments.html?status=verifying">' + d.toVerify + ' bKash/Nagad payment(s) to verify</a></span></li>' +
        d.lowStock.map(function (p) { return '<li><span class="tick"></span><span>Low stock: ' + esc(p.name) + ' (' + p.stock + ' left)</span></li>'; }).join('') +
        '</ul></section></div></div>';
    }, fail);
  }

  /* ---------- orders list ---------- */
  function ordersPage() {
    var qs = new URLSearchParams(location.search), st = qs.get('status') || '', q = '', pay = '';
    app.innerHTML = '<div class="page-head"><div><h1>Orders</h1><p>Confirm, pack and ship customer orders.</p></div></div><div id="tabs"></div>' +
      '<div class="toolbar"><div class="grow"><label class="sr" for="oq">Search orders</label><input id="oq" type="search" placeholder="Search order no., name, phone, district…"></div>' +
      '<select id="opay" aria-label="Payment method"><option value="">All payments</option><option value="cod">COD</option><option value="bkash">bKash</option><option value="nagad">Nagad</option><option value="card">Card</option></select><a class="btn" id="csv" href="#">Export CSV</a></div>' +
      '<section class="card flush"><div class="table-wrap"><table class="table stack"><thead><tr><th>Order</th><th>Customer</th><th>District</th><th>Items</th><th>Total</th><th>Payment</th><th>Status</th><th>Courier</th><th></th></tr></thead><tbody id="rows"></tbody></table></div></section>';
    var load = function () {
      var p = new URLSearchParams(); if (st) p.set('status', st); if (q) p.set('q', q); if (pay) p.set('pay', pay);
      $('#csv').href = '/api/admin/orders.csv?' + p.toString();
      api('/orders?' + p.toString()).then(function (d) {
        var names = ['Pending', 'Confirmed', 'Packed', 'Shipped', 'Delivered', 'Cancelled', 'Returned'];
        $('#tabs').innerHTML = '<div class="tabs-bar" role="tablist"><button class="' + (st ? '' : 'on') + '" data-st="">All <small>' + d.total + '</small></button>' + names.map(function (n) { return '<button class="' + (st === n ? 'on' : '') + '" data-st="' + n + '">' + n + ' <small>' + (d.counts[n] || 0) + '</small></button>'; }).join('') + '</div>';
        $('#rows').innerHTML = d.rows.map(function (o) {
          return '<tr><td class="first" data-label="Order">' + ordLink(o.order_no) + '<small>' + when(o.created_at) + '</small></td><td data-label="Customer">' + esc(o.customer_name) + '<small>' + esc(o.phone) + '</small></td><td data-label="District">' + esc(o.district) + '</td><td data-label="Items">' + o.items + '</td><td data-label="Total"><b>' + tk(o.total) + '</b></td><td data-label="Payment">' + PAYNAME[o.payment_method] + '<small>' + payBadge(o.payment_status) + '</small></td><td data-label="Status">' + statusBadge(o.status) + '</td><td data-label="Courier">' + (o.courier ? esc(o.courier) + '<small>' + esc(o.consignment_id || '—') + '</small>' : '<span class="muted">Not assigned</span>') + '</td><td><a class="btn btn-sm" href="order-view.html?o=' + encodeURIComponent(o.order_no) + '">View</a></td></tr>';
        }).join('') || '<tr><td colspan="9" class="muted" style="padding:24px">No orders match.</td></tr>';
      }, fail);
    };
    app.addEventListener('click', function (e) { var b = e.target.closest('[data-st]'); if (b) { st = b.dataset.st; load(); } });
    $('#oq').addEventListener('input', debounce(function (e) { q = e.target.value.trim(); load(); }, 250));
    $('#opay').addEventListener('change', function (e) { pay = e.target.value; load(); });
    load();
  }

  /* ---------- order detail ---------- */
  function orderPage() {
    var no = new URLSearchParams(location.search).get('o');
    if (!no) { app.innerHTML = '<p>No order selected. <a href="orders.html">Back to orders</a></p>'; return; }
    var enc = encodeURIComponent(no);
    var post = function (path, body, ok) { return api('/orders/' + enc + path, 'POST', body).then(function (d) { toast(ok || 'Saved'); render(d); }, fail); };
    function render(d) {
      var o = d.order, steps = ['Placed', 'Confirmed', 'Packed', 'Shipped', 'Delivered'], idx = { Pending: 0, Confirmed: 1, Packed: 2, Shipped: 3, Delivered: 5 }[o.status];
      var s = d.shipment, pending = d.payments.filter(function (p) { return p.kind === 'charge' && (p.status === 'verifying' || p.status === 'pending'); })[0];
      var paid = d.payments.some(function (p) { return p.kind === 'charge' && p.status === 'paid'; });
      var subtotal = d.items.reduce(function (a, i) { return a + i.line_total; }, 0);
      var payActions = '';
      if (pending && pending.status === 'verifying') payActions += '<button class="btn btn-sm btn-primary" data-pay="verify">Verify payment</button><button class="btn btn-sm btn-danger" data-pay="reject">Reject</button>';
      if (pending && pending.method === 'cod') payActions += '<button class="btn btn-sm" data-pay="mark_paid">Mark cash received</button>';
      if (paid) payActions += '<button class="btn btn-sm btn-danger" data-pay="refund">Record refund</button>';
      app.innerHTML = '<div class="page-head"><div><h1>Order ' + esc(o.orderNo) + '</h1><p>Placed ' + when(o.createdAt) + ' · ' + esc(o.district) + '</p></div><div class="page-actions"><a class="btn" href="orders.html">← Orders</a><button class="btn" type="button" onclick="window.print()">Print invoice</button></div></div>' +
        '<div class="cols"><div>' +
        '<section class="card"><div class="head"><h2>Order progress</h2>' + statusBadge(o.status) + '</div>' +
        (idx === undefined ? '<p class="muted">This order is ' + esc(o.status.toLowerCase()) + '. No further steps.</p>' :
          '<div class="steps">' + steps.map(function (n, i) { return '<div class="step ' + (i < idx ? 'done' : i === idx ? 'now' : '') + '"><i>' + (i < idx ? '✓' : i + 1) + '</i>' + n + '</div>'; }).join('') + '</div>') +
        (d.nextStatuses.length ? '<div class="form-row mt"><div class="field"><label for="ns">Move to</label><select id="ns">' + d.nextStatuses.map(function (n) { return '<option>' + n + '</option>'; }).join('') + '</select></div><div class="field"><label for="nn">Note (optional)</label><input id="nn" maxlength="300"></div></div><button class="btn btn-primary" id="setStatus" type="button">Update status</button>' : '') + '</section>' +
        '<section class="card flush"><div class="head"><h2>Items</h2></div><div class="table-wrap"><table class="table stack"><thead><tr><th>Product</th><th>Options</th><th>Price</th><th>Qty</th><th>Total</th></tr></thead><tbody>' +
        d.items.map(function (i) { return '<tr><td class="first" data-label="Product"><span style="display:flex;gap:12px;align-items:center"><img class="thumb" src="../' + esc(i.image) + '" alt="" width="44" height="55"><span class="name">' + esc(i.name) + '</span></span></td><td data-label="Options">' + esc(i.size) + (i.color ? ' · ' + esc(i.color) : '') + '</td><td data-label="Price">' + tk(i.unit_price) + '</td><td data-label="Qty">' + i.qty + '</td><td data-label="Total">' + tk(i.line_total) + '</td></tr>'; }).join('') +
        '</tbody></table></div><div style="padding:16px 20px;max-width:360px;margin-left:auto"><div class="sum-line"><span>Subtotal</span><span>' + tk(subtotal) + '</span></div><div class="sum-line"><span>Delivery</span><span>' + tk(o.shipping) + '</span></div><div class="sum-line"><span>Discount' + (o.couponCode ? ' (' + esc(o.couponCode) + ')' : '') + '</span><span>−' + tk(o.discount) + '</span></div><div class="sum-line total"><span>Total</span><span>' + tk(o.total) + '</span></div></div></section>' +

        '<div class="grid-2"><section class="card"><h2>Payment</h2><dl class="kv"><dt>Method</dt><dd>' + PAYNAME[o.paymentMethod] + '</dd><dt>Status</dt><dd>' + payBadge(o.paymentStatus) + '</dd>' +
        d.payments.map(function (p) { return '<dt>' + (p.kind === 'refund' ? 'Refund' : 'Attempt') + '</dt><dd>' + tk(p.amount) + ' · ' + payBadge(p.status) + (p.trx_id ? '<br><small>TrxID ' + esc(p.trx_id) + '</small>' : '') + (p.gateway_tran_id ? '<br><small>' + esc(p.gateway_tran_id) + '</small>' : '') + (p.note ? '<br><small class="muted">' + esc(p.note) + '</small>' : '') + '</dd>'; }).join('') +
        '</dl><div class="page-actions mt">' + payActions + '</div><div id="refundBox" hidden class="mt"><div class="field"><label for="ra">Refund amount (৳)</label><input id="ra" type="number" min="1"></div><div class="field"><label for="rr">Reason</label><input id="rr" maxlength="200"></div><button class="btn btn-sm btn-danger" id="doRefund" type="button">Record refund</button><p class="muted sm">This only records the refund here. Send the money back from your bKash/Nagad/gateway account.</p></div></section>' +

        '<section class="card"><h2>Courier</h2>' + (s ? '<dl class="kv"><dt>Courier</dt><dd>' + esc(s.courierName) + '</dd><dt>Consignment</dt><dd>' + esc(s.consignmentId || '—') + '</dd><dt>Status</dt><dd>' + esc(s.subStatus || 'Not shipped yet') + '</dd><dt>COD to collect</dt><dd>' + (s.codAmount ? tk(s.codAmount) : '৳0 (prepaid)') + '</dd><dt>Rider</dt><dd>' + esc(s.riderName || '—') + (s.riderPhone ? ' · ' + esc(s.riderPhone) : '') + '</dd><dt>ETA</dt><dd>' + esc(s.eta || '—') + '</dd></dl>' + (s.trackingUrl ? '<p><a class="btn btn-sm" target="_blank" rel="noopener" href="' + esc(s.trackingUrl) + '">Courier site</a></p>' : '') : '<p class="muted">No courier assigned yet.</p>') +
        (['Confirmed', 'Packed', 'Shipped'].indexOf(o.status) > -1 ? '<div class="mt"><div class="field"><label for="cc">Courier</label><select id="cc">' + d.couriers.map(function (c) { return '<option value="' + esc(c.code) + '"' + (s && s.courier === c.code ? ' selected' : '') + '>' + esc(c.name) + '</option>'; }).join('') + '</select></div><div class="form-row"><div class="field"><label for="cn">Consignment ID</label><input id="cn" maxlength="60" value="' + esc(s ? s.consignmentId : '') + '"></div><div class="field"><label for="ce">ETA</label><input id="ce" maxlength="40" placeholder="e.g. Tomorrow" value="' + esc(s ? s.eta : '') + '"></div></div><div class="form-row"><div class="field"><label for="cr">Rider name</label><input id="cr" maxlength="60" value="' + esc(s ? s.riderName : '') + '"></div><div class="field"><label for="cp">Rider phone</label><input id="cp" maxlength="20" value="' + esc(s ? s.riderPhone : '') + '"></div></div><button class="btn btn-sm btn-primary" id="saveShip" type="button">' + (s ? 'Update courier' : 'Assign courier') + '</button></div>' : '') +
        '</section></div>' +

        (o.status === 'Shipped' ? '<section class="card"><h2>Add a tracking update</h2><p class="muted sm">Shown to the customer on the Track Order page.</p><div class="form-row"><div class="field"><label for="es">Update</label><select id="es">' + d.subStatuses.map(function (x) { return '<option>' + esc(x) + '</option>'; }).join('') + '</select></div><div class="field"><label for="el">Location (optional)</label><input id="el" maxlength="80"></div></div><div class="field"><label for="ed">Details (optional)</label><input id="ed" maxlength="300"></div><button class="btn btn-sm btn-primary" id="addEvent" type="button">Add update</button></section>' : '') +

        '<section class="card"><h2>Activity</h2><ul class="timeline">' + d.events.map(function (e, i) { return '<li class="' + (i === 0 ? 'first' : '') + '"><b>' + esc(e.title) + '</b>' + (e.detail ? '<div>' + esc(e.detail) + '</div>' : '') + '<time>' + when(e.created_at) + (e.location ? ' · ' + esc(e.location) : '') + ' · ' + esc(e.actor) + (e.is_public ? '' : ' · internal') + '</time></li>'; }).join('') + '</ul></section>' +
        '</div><aside><section class="card"><h2>Customer</h2><p style="margin:0"><b>' + esc(o.name) + '</b></p><p class="muted" style="margin:0 0 10px">' + d.customerStats.n + ' order(s) · ' + tk(d.customerStats.spent) + ' spent</p><p style="margin:0">' + esc(o.phone) + '</p>' + (o.email ? '<p style="margin:0">' + esc(o.email) + '</p>' : '') + '</section>' +
        '<section class="card"><h2>Delivery address</h2><p style="margin:0;white-space:pre-line">' + esc(o.address) + '<br>' + esc(o.district) + '</p>' + (o.note ? '<p class="muted mt" style="margin-bottom:0">Customer note: “' + esc(o.note) + '”</p>' : '') + '</section>' +
        '<section class="card"><h2>Internal notes</h2><div class="field"><label class="sr" for="inote">Note</label><textarea id="inote" rows="3" maxlength="1000" placeholder="Add a private note…">' + esc(o.internalNote || '') + '</textarea></div><button class="btn btn-sm" id="saveNote" type="button">Save note</button></section></aside></div>';

      var el = function (id) { return document.getElementById(id); };
      if (el('setStatus')) el('setStatus').onclick = function () { post('/status', { status: el('ns').value, note: el('nn').value }, 'Status updated'); };
      if (el('saveShip')) el('saveShip').onclick = function () { post('/shipment', { courier: el('cc').value, consignmentId: el('cn').value, eta: el('ce').value, riderName: el('cr').value, riderPhone: el('cp').value }, 'Courier saved'); };
      if (el('addEvent')) el('addEvent').onclick = function () { post('/events', { subStatus: el('es').value, location: el('el').value, detail: el('ed').value }, 'Tracking updated'); };
      el('saveNote').onclick = function () { post('/note', { note: el('inote').value }, 'Note saved'); };
      Array.prototype.forEach.call(document.querySelectorAll('[data-pay]'), function (b) {
        b.onclick = function () {
          var a = b.dataset.pay;
          if (a === 'refund') { el('refundBox').hidden = false; el('ra').focus(); return; }
          if (a === 'reject') { var why = prompt('Why is this payment being rejected? (shown to the customer)', 'Transaction not found'); if (why === null) return; post('/payment', { action: a, reason: why }, 'Payment rejected'); return; }
          if (a === 'mark_paid' && !confirm('Mark this cash payment as received?')) return;
          post('/payment', { action: a }, 'Payment updated');
        };
      });
      if (el('doRefund')) el('doRefund').onclick = function () { post('/payment', { action: 'refund', amount: Number(el('ra').value), reason: el('rr').value }, 'Refund recorded'); };
    }
    api('/orders/' + enc).then(render, function (e) { fail(e); app.innerHTML = '<p>Order not found. <a href="orders.html">Back to orders</a></p>'; });
  }

  /* ---------- tracking board ---------- */
  function trackingPage() {
    api('/tracking').then(function (d) {
      var cat = function (r) { return r.status === 'Delivered' ? 'delivered' : r.status === 'Returned' ? 'returned' : r.status === 'Packed' ? 'ready' : r.sub_status === 'Out for delivery' ? 'ofd' : 'transit'; };
      var cnt = function (c) { return d.rows.filter(function (r) { return cat(r) === c; }).length; }, cur = 'all';
      app.innerHTML = '<div class="page-head"><div><h1>Order tracking</h1><p>Follow every parcel from packing to doorstep.</p></div></div>' +
        '<div class="grid-4"><div class="card stat"><div class="lbl">Ready for pickup</div><div class="val">' + cnt('ready') + '</div></div><div class="card stat"><div class="lbl">In transit</div><div class="val">' + cnt('transit') + '</div></div><div class="card stat"><div class="lbl">Out for delivery</div><div class="val">' + cnt('ofd') + '</div></div><div class="card stat"><div class="lbl">Delivered</div><div class="val">' + cnt('delivered') + '</div></div></div>' +
        '<div class="tabs-bar" id="tt">' + [['all', 'All'], ['ready', 'Ready for pickup'], ['transit', 'In transit'], ['ofd', 'Out for delivery'], ['delivered', 'Delivered'], ['returned', 'Returned']].map(function (t) { return '<button data-c="' + t[0] + '" class="' + (t[0] === 'all' ? 'on' : '') + '">' + t[1] + '</button>'; }).join('') + '</div>' +
        '<section class="card flush"><div class="table-wrap"><table class="table stack"><thead><tr><th>Order</th><th>Customer</th><th>Courier</th><th>Consignment</th><th>Status</th><th>ETA</th><th></th></tr></thead><tbody id="tr"></tbody></table></div></section>';
      var draw = function () {
        $('#tr').innerHTML = d.rows.filter(function (r) { return cur === 'all' || cat(r) === cur; }).map(function (r) {
          return '<tr><td class="first" data-label="Order">' + ordLink(r.order_no) + '<small>' + when(r.created_at) + '</small></td><td data-label="Customer">' + esc(r.customer_name) + '<small>' + esc(r.district) + '</small></td><td data-label="Courier">' + (r.courier ? esc(r.courier) : '<span class="muted">Not assigned</span>') + '</td><td data-label="Consignment">' + esc(r.consignment_id || '—') + '</td><td data-label="Status">' + statusBadge(r.status) + (r.sub_status && r.status === 'Shipped' ? '<small>' + esc(r.sub_status) + '</small>' : '') + '</td><td data-label="ETA">' + esc(r.eta || '—') + '</td><td><a class="btn btn-sm" href="order-view.html?o=' + encodeURIComponent(r.order_no) + '">Manage</a></td></tr>';
        }).join('') || '<tr><td colspan="7" class="muted" style="padding:24px">Nothing here.</td></tr>';
      };
      $('#tt').addEventListener('click', function (e) { var b = e.target.closest('[data-c]'); if (!b) return; cur = b.dataset.c; Array.prototype.forEach.call($('#tt').children, function (x) { x.classList.toggle('on', x === b); }); draw(); });
      draw();
    }, fail);
  }

  /* ---------- payments ---------- */
  function paymentsPage() {
    var qs = new URLSearchParams(location.search), f = { method: '', status: qs.get('status') || '', q: '' };
    app.innerHTML = '<div class="page-head"><div><h1>Payments</h1><p>Payment history and wallet payments waiting for verification.</p></div></div><div id="ps"></div>' +
      '<div class="toolbar"><div class="grow"><label class="sr" for="pq">Search</label><input id="pq" type="search" placeholder="Search transaction ID, order, customer…"></div>' +
      '<select id="pm" aria-label="Method"><option value="">All methods</option><option value="cod">COD</option><option value="bkash">bKash</option><option value="nagad">Nagad</option><option value="card">Card</option></select>' +
      '<select id="pst" aria-label="Status"><option value="">All statuses</option><option value="verifying">To verify</option><option value="paid">Paid</option><option value="pending">Pending / COD due</option><option value="failed">Failed</option><option value="rejected">Rejected</option><option value="refunded">Refunded</option></select></div>' +
      '<section class="card flush"><div class="table-wrap"><table class="table stack"><thead><tr><th>Reference</th><th>Order</th><th>Customer</th><th>Method</th><th>Amount</th><th>Status</th><th>Note</th></tr></thead><tbody id="pr"></tbody></table></div></section>';
    $('#pst').value = f.status;
    var load = function () {
      var p = new URLSearchParams(); Object.keys(f).forEach(function (k) { if (f[k]) p.set(k, f[k]); });
      api('/payments?' + p.toString()).then(function (d) {
        var s = d.stats;
        $('#ps').innerHTML = '<div class="grid-4"><div class="card stat"><div class="lbl">Collected (this month)</div><div class="val">' + tk(s.collected) + '</div></div><div class="card stat"><div class="lbl">Digital payments</div><div class="val">' + tk(s.digital) + '</div><div class="delta muted">bKash · Nagad · Card</div></div><div class="card stat"><div class="lbl">COD yet to collect</div><div class="val">' + tk(s.codDue) + '</div></div><div class="card stat"><div class="lbl">Refunded</div><div class="val">' + tk(s.refunded) + '</div></div></div>' +
          (s.toVerify ? '<div class="notice warn"><span>' + s.toVerify + ' wallet payment(s) are waiting for you to verify. Open the order to check the TrxID against your bKash/Nagad statement.</span></div>' : '');
        $('#pr').innerHTML = d.rows.map(function (p) {
          return '<tr><td class="first" data-label="Reference"><span class="name">' + esc(p.trx_id || p.gateway_tran_id || (p.method === 'cod' ? 'COD' : '—')) + '</span><small>' + when(p.created_at) + '</small></td><td data-label="Order">' + ordLink(p.order_no) + '</td><td data-label="Customer">' + esc(p.customer_name) + '</td><td data-label="Method">' + PAYNAME[p.method] + (p.kind === 'refund' ? ' <small>refund</small>' : '') + '</td><td data-label="Amount"><b>' + (p.kind === 'refund' ? '−' : '') + tk(p.amount) + '</b></td><td data-label="Status">' + payBadge(p.status) + '</td><td data-label="Note"><span class="muted">' + esc(p.note || '') + '</span></td></tr>';
        }).join('') || '<tr><td colspan="7" class="muted" style="padding:24px">No payments match.</td></tr>';
      }, fail);
    };
    $('#pq').addEventListener('input', debounce(function (e) { f.q = e.target.value.trim(); load(); }, 250));
    $('#pm').addEventListener('change', function (e) { f.method = e.target.value; load(); });
    $('#pst').addEventListener('change', function (e) { f.status = e.target.value; load(); });
    load();
  }

  /* ---------- coupons ---------- */
  function couponsPage() {
    var load = function () {
      api('/coupons').then(function (d) {
        var label = function (c) { return c.type === 'percent' ? c.value + '% off' : c.type === 'fixed' ? tk(c.value) + ' off' : 'Free delivery'; };
        var state = function (c) { return !c.active ? badge('b-mute', 'Disabled') : c.expires_at && c.expires_at < d.now ? badge('b-mute', 'Expired') : c.usage_limit != null && c.used_count >= c.usage_limit ? badge('b-mute', 'Used up') : badge('b-ok', 'Active'); };
        app.innerHTML = '<div class="page-head"><div><h1>Coupons</h1><p>Discount codes for your customers.</p></div></div><div class="cols-2-1"><section class="card flush"><div class="table-wrap"><table class="table stack"><thead><tr><th>Code</th><th>Discount</th><th>Min order</th><th>Used</th><th>Expires</th><th>Status</th><th></th></tr></thead><tbody>' +
          d.rows.map(function (c) { return '<tr><td class="first" data-label="Code"><span class="name">' + esc(c.code) + '</span></td><td data-label="Discount">' + label(c) + '</td><td data-label="Min order">' + tk(c.min_subtotal) + '</td><td data-label="Used">' + c.used_count + ' / ' + (c.usage_limit == null ? '∞' : c.usage_limit) + '</td><td data-label="Expires">' + (c.expires_at ? day(c.expires_at) : '—') + '</td><td data-label="Status">' + state(c) + '</td><td><button class="btn btn-sm" data-tg="' + esc(c.code) + '" data-on="' + (c.active ? 1 : 0) + '">' + (c.active ? 'Disable' : 'Enable') + '</button></td></tr>'; }).join('') +
          '</tbody></table></div></section><section class="card"><h2>New coupon</h2><div class="field"><label for="cp1">Code</label><input id="cp1" maxlength="30" placeholder="e.g. EID200"></div><div class="form-row"><div class="field"><label for="cp2">Type</label><select id="cp2"><option value="percent">Percentage</option><option value="fixed">Fixed amount</option><option value="freeship">Free delivery</option></select></div><div class="field"><label for="cp3">Value</label><input id="cp3" type="number" min="1"></div></div><div class="form-row"><div class="field"><label for="cp4">Minimum order (৳)</label><input id="cp4" type="number" min="0"></div><div class="field"><label for="cp5">Usage limit</label><input id="cp5" type="number" min="1"></div></div><div class="field"><label for="cp6">Expiry date</label><input id="cp6" type="date"></div><button class="btn btn-primary" id="mk" type="button">Create coupon</button></section></div>';
        $('#mk').onclick = function () {
          api('/coupons', 'POST', { code: $('#cp1').value, type: $('#cp2').value, value: $('#cp3').value, minSubtotal: $('#cp4').value, usageLimit: $('#cp5').value, expiresAt: $('#cp6').value }).then(function () { toast('Coupon created'); load(); }, fail);
        };
        app.onclick = function (e) { var b = e.target.closest('[data-tg]'); if (b) api('/coupons/' + encodeURIComponent(b.dataset.tg), 'PATCH', { active: b.dataset.on !== '1' }).then(load, fail); };
      }, fail);
    };
    load();
  }

  ({ dashboard: dashboard, orders: ordersPage, order: orderPage, tracking: trackingPage, payments: paymentsPage, coupons: couponsPage })[page]();
})();
