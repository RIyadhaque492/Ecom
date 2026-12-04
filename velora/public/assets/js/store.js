(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var V = window.VELORA || { products: [], districts: [], cur: '৳' };
  var byId = {}; V.products.forEach(function (p) { byId[p.id] = p; });
  var fmt = function (n) { return V.cur + Number(n).toLocaleString('en-US'); };
  var store = {
    get: function (k, d) { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  };
  var vt = function (n, p) { if (window.vtrack) window.vtrack(n, p); };

  /* ---------- toast ---------- */
  var toastEl, toastT;
  function toast(msg) {
    if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'toast'; toastEl.setAttribute('role', 'status'); document.body.appendChild(toastEl); }
    toastEl.textContent = msg; toastEl.classList.add('show');
    clearTimeout(toastT); toastT = setTimeout(function () { toastEl.classList.remove('show'); }, 2600);
  }

  /* ---------- API + cart store (the server owns the cart; localStorage only caches the bag count) ---------- */
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var API = (window.VELORA_API_BASE || '') + '/api';
  function api(path, method, body) {
    var opt = { method: method || 'GET', credentials: 'same-origin', headers: {} };
    if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    return fetch(API + path, opt).then(function (r) {
      return r.text().then(function (txt) {
        var j = null; try { j = JSON.parse(txt); } catch (x) {}
        if (j === null) throw Object.assign(new Error('The shop server is not running at this address. Start it with "npm start" and open the site from that address (for example http://localhost:3000), not as a file or from a static host.'), { status: r.status });
        if (!r.ok) { var e = new Error(j.error || 'Something went wrong. Please try again.'); e.status = r.status; throw e; }
        return j;
      });
    }, function () { throw new Error('Cannot reach the shop server. Check your connection and try again.'); });
  }
  var cartState = { items: [], count: store.get('velora_cart_count', 0), subtotal: 0, discount: 0, shipping: null, total: 0, coupon: null, freeOver: V.freeOver || 0 };
  function setCart(c) { cartState = c; store.set('velora_cart_count', c.count || 0); badge(); return c; }
  function badge() {
    $$('[data-cart-count]').forEach(function (b) { b.textContent = cartState.count; b.setAttribute('data-n', cartState.count); });
  }
  function refreshCart(district) { return api('/cart' + (district ? '?district=' + encodeURIComponent(district) : '')).then(setCart); }
  function trackPayload(items, orderId, total) {
    var mapped = items.map(function (i) { return { id: i.productId, name: i.name, price: i.unitPrice, qty: i.qty }; });
    var sum = mapped.reduce(function (a, i) { return a + i.price * i.qty; }, 0);
    return { value: total || sum, currency: 'BDT', ids: mapped.map(function (i) { return i.id; }), items: mapped, order_id: orderId };
  }
  badge();
  // One-time import of a bag built before the server existed
  var legacy = store.get('velora_cart', []);
  var cartReady = (legacy.length ? api('/cart/merge', 'POST', { items: legacy }).then(function (c) { try { localStorage.removeItem('velora_cart'); } catch (e) {} return c; }) : refreshCart()).then(setCart, function () { return cartState; });

  /* ---------- drawer, search ---------- */
  var nav = $('#nav'), scrim = $('.drawer-scrim');
  function drawer(el, open) {
    if (!el) return;
    el.classList.toggle('open', open); scrim.classList.toggle('open', open);
    document.body.style.overflow = open ? 'hidden' : '';
  }
  $$('[data-drawer="nav"]').forEach(function (b) { b.addEventListener('click', function () { drawer(nav, !nav.classList.contains('open')); }); });
  var filters = $('#filters');
  $$('[data-drawer="filters"]').forEach(function (b) { b.addEventListener('click', function () { drawer(filters, !filters.classList.contains('open')); }); });
  if (scrim) scrim.addEventListener('click', function () { drawer(nav, false); drawer(filters, false); });

  var sp = $('#searchPanel');
  function openSearch() { sp.classList.add('open'); var i = $('input', sp); i.focus(); }
  function closeSearch() { sp.classList.remove('open'); }
  $$('[data-search]').forEach(function (b) { b.addEventListener('click', openSearch); });
  if (sp) {
    sp.addEventListener('click', function (e) { if (e.target === sp) closeSearch(); });
    var si = $('input', sp), out = $('.search-results', sp);
    si.addEventListener('input', function () {
      var q = si.value.trim().toLowerCase();
      if (q.length < 2) { out.innerHTML = ''; return; }
      var hits = V.products.filter(function (p) { return (p.name + ' ' + p.col).toLowerCase().indexOf(q) > -1; }).slice(0, 6);
      out.innerHTML = hits.length ? hits.map(function (p) {
        return '<a class="sr-item" href="' + p.url + '"><img src="' + p.img + '" alt="" width="44" height="55"><span>' + p.name + '</span><b>' + fmt(p.sale || p.price) + '</b></a>';
      }).join('') : '<p class="muted" style="padding:10px">No shirts match “' + q.replace(/</g, '') + '”.</p>';
    });
    $('form', sp).addEventListener('submit', function () { vt('Search', { search: si.value.trim() }); });
  }
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closeSearch(); drawer(nav, false); drawer(filters, false); $$('.modal.open').forEach(function (m) { m.classList.remove('open'); }); }
  });

  /* ---------- hero slider ---------- */
  var hero = $('[data-slider]');
  if (hero) {
    var slides = $$('.slide', hero), dots = $$('.dots button', hero), cur = 0, timer;
    var go = function (n) {
      cur = (n + slides.length) % slides.length;
      slides.forEach(function (s, i) { s.classList.toggle('is-active', i === cur); });
      dots.forEach(function (d, i) { d.classList.toggle('on', i === cur); });
    };
    var play = function () {
      clearInterval(timer);
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) timer = setInterval(function () { go(cur + 1); }, 6000);
    };
    $('.prev', hero).addEventListener('click', function () { go(cur - 1); play(); });
    $('.next', hero).addEventListener('click', function () { go(cur + 1); play(); });
    dots.forEach(function (d, i) { d.addEventListener('click', function () { go(i); play(); }); });
    var sx = 0;
    hero.addEventListener('touchstart', function (e) { sx = e.touches[0].clientX; }, { passive: true });
    hero.addEventListener('touchend', function (e) { var dx = e.changedTouches[0].clientX - sx; if (Math.abs(dx) > 50) { go(cur + (dx < 0 ? 1 : -1)); play(); } });
    play();
  }

  /* ---------- modals ---------- */
  $$('[data-open-modal]').forEach(function (b) {
    b.addEventListener('click', function () { var m = $('#modal-' + b.getAttribute('data-open-modal')); if (m) m.classList.add('open'); });
  });
  $$('.modal').forEach(function (m) {
    m.addEventListener('click', function (e) { if (e.target === m || e.target.closest('[data-close-modal]')) m.classList.remove('open'); });
  });

  /* ---------- demo forms (newsletter / contact) ---------- */
  $$('[data-demo-form]').forEach(function (f) {
    f.addEventListener('submit', function (e) { e.preventDefault(); toast(f.getAttribute('data-demo-form') || 'Thank you!'); f.reset(); });
  });

  /* ---------- shop: filter + sort ---------- */
  var grid = $('#shopGrid');
  if (grid) {
    var cards = $$('.card', grid), form = $('#filterForm'), sortSel = $('#sortSel'), countEl = $('#resultCount'), emptyEl = $('#emptyMsg');
    var params = new URLSearchParams(location.search);
    if (params.get('col') && form) { $$('input[name=col]', form).forEach(function (c) { c.checked = c.value === params.get('col'); }); }
    if (params.get('sale') === '1' && form) { $('input[name=sale]', form).checked = true; }
    if (params.get('sort') && sortSel) sortSel.value = params.get('sort');
    var apply = function () {
      var cols = form ? $$('input[name=col]:checked', form).map(function (c) { return c.value; }) : [];
      var sizes = form ? $$('input[name=size]:checked', form).map(function (c) { return c.value; }) : [];
      var max = form && $('#priceMax') ? +$('#priceMax').value : 1e9;
      var sale = form && $('input[name=sale]', form) ? $('input[name=sale]', form).checked : false;
      var q = (params.get('q') || '').toLowerCase();
      var shown = [];
      cards.forEach(function (c) {
        var ok = (!cols.length || cols.indexOf(c.dataset.col) > -1) &&
          (!sizes.length || sizes.some(function (s) { return c.dataset.sizes.split(' ').indexOf(s) > -1; })) &&
          (+c.dataset.price <= max) && (!sale || c.dataset.sale === '1') &&
          (!q || (c.dataset.name + ' ' + c.dataset.col).toLowerCase().indexOf(q) > -1);
        c.hidden = !ok; if (ok) shown.push(c);
      });
      var s = sortSel ? sortSel.value : 'new';
      var key = { 'new': function (a, b) { return a.dataset.i - b.dataset.i; }, 'price-asc': function (a, b) { return a.dataset.price - b.dataset.price; },
        'price-desc': function (a, b) { return b.dataset.price - a.dataset.price; }, 'best': function (a, b) { return b.dataset.rev - a.dataset.rev; },
        'name': function (a, b) { return a.dataset.name.localeCompare(b.dataset.name); } }[s];
      cards.slice().sort(key).forEach(function (c) { grid.appendChild(c); });
      if (countEl) countEl.textContent = shown.length + (shown.length === 1 ? ' shirt' : ' shirts');
      if (emptyEl) emptyEl.hidden = shown.length > 0;
      if ($('#priceOut')) $('#priceOut').textContent = V.cur + Number(max).toLocaleString('en-US');
    };
    if (form) { form.addEventListener('input', apply); form.addEventListener('reset', function () { setTimeout(apply, 0); }); }
    if (sortSel) sortSel.addEventListener('change', apply);
    apply();
  }

  /* ---------- product page ---------- */
  var main = $('[data-product]');
  if (main) {
    var p = byId[main.dataset.product];
    vt('ViewContent', { value: p.sale || p.price, currency: 'BDT', ids: [p.id], name: p.name, items: [{ id: p.id, name: p.name, price: p.sale || p.price, qty: 1 }] });
    var mainImg = $('#mainImg');
    $$('.thumb').forEach(function (t) {
      t.addEventListener('click', function () { mainImg.src = t.dataset.src; $$('.thumb').forEach(function (x) { x.classList.remove('on'); }); t.classList.add('on'); });
    });
    var qty = $('#qty');
    $$('[data-qty]').forEach(function (b) { b.addEventListener('click', function () { qty.value = Math.max(1, Math.min(20, (+qty.value || 1) + (+b.dataset.qty))); }); });
    var bf = $('#buyForm'), mode = 'add';
    $$('button[data-mode]', bf).forEach(function (b) { b.addEventListener('click', function () { mode = b.dataset.mode; }); });
    var sticky = $('.sticky-buy');
    $$('[data-sticky-add]').forEach(function (b) { b.addEventListener('click', function () { mode = 'add'; bf.requestSubmit(); }); });
    bf.addEventListener('submit', function (e) {
      e.preventDefault();
      var size = $('input[name=size]:checked', bf), color = $('input[name=color]:checked', bf), msg = $('#buyMsg');
      var sizeSet = $('input[name=size]', bf).closest('fieldset'), sizeErr = $('.opt-err', sizeSet);
      if (!size) {
        if (!sizeErr) { sizeErr = document.createElement('p'); sizeErr.className = 'opt-err'; sizeErr.setAttribute('role', 'alert'); sizeErr.textContent = 'Please choose a size first.'; sizeSet.appendChild(sizeErr); }
        sizeSet.classList.remove('has-err'); void sizeSet.offsetWidth; sizeSet.classList.add('has-err'); // restart the shake
        sizeSet.scrollIntoView({ block: 'center', behavior: 'smooth' }); toast('Please choose a size first');
        return;
      }
      sizeSet.classList.remove('has-err'); if (sizeErr) sizeErr.remove();
      msg.hidden = true;
      var n = Math.max(1, Math.min(20, +qty.value || 1));
      var addBtns = $$('button[type=submit],[data-sticky-add]', document).concat([]); addBtns.forEach(function (b) { b.disabled = true; });
      api('/cart/items', 'POST', { productId: p.id, size: size.value, color: color ? color.value : '', qty: n }).then(function (c) {
        setCart(c);
        vt('AddToCart', { value: (p.sale || p.price) * n, currency: 'BDT', ids: [p.id], name: p.name, items: [{ id: p.id, name: p.name, price: p.sale || p.price, qty: n }] });
        if (mode === 'buy') location.href = 'checkout.html'; else toast('Added to your bag ✓');
      }, function (err) { msg.textContent = err.message; msg.hidden = false; }).then(function () { addBtns.forEach(function (b) { b.disabled = false; }); });
    });
    if (sticky && 'IntersectionObserver' in window) {
      new IntersectionObserver(function (en) { sticky.classList.toggle('show', !en[0].isIntersecting && en[0].boundingClientRect.top < 0); }).observe($('.buy-row', bf));
    }
  }

  /* ---------- cart page ---------- */
  var cartRoot = $('#cartRoot');
  if (cartRoot) {
    var cartMsg = '';
    var renderCart = function () {
      var c = cartState, items = c.items, sub = c.subtotal;
      if (!items.length) {
        cartRoot.innerHTML = '<div class="empty"><h2 style="font-family:var(--serif);margin-bottom:10px">Your bag is empty</h2><p>Find a shirt you love and it will show up here.</p><a class="btn btn-dark" href="shop.html">Shop shirts</a></div>';
        return;
      }
      var free = c.freeOver || 0, pct = free ? Math.min(100, Math.round(sub / free * 100)) : 0;
      cartRoot.innerHTML = '<div class="cart-grid"><div>' + items.map(function (i) {
        return '<div class="cart-row"><a href="' + esc(i.url) + '"><img src="' + esc(i.image) + '" alt="" width="96" height="120"></a><div><h3><a href="' + esc(i.url) + '">' + esc(i.name) + '</a></h3>' +
          '<div class="opts">Size ' + esc(i.size) + (i.color ? ' · ' + esc(i.color) : '') + '</div><div class="opts">' + fmt(i.unitPrice) + ' each</div>' +
          (i.inStock ? '' : '<div class="opts" style="color:var(--err)">Only ' + i.stock + ' left — please lower the quantity</div>') +
          '<button class="rm" data-rm="' + i.id + '">Remove</button></div>' +
          '<div class="qty" data-i="' + i.id + '"><button type="button" data-d="-1" aria-label="Decrease">−</button><input value="' + i.qty + '" readonly aria-label="Quantity"><button type="button" data-d="1" aria-label="Increase">+</button></div>' +
          '<div class="cart-line">' + fmt(i.lineTotal) + '</div></div>';
      }).join('') + '</div><aside class="box summary"><h2>Order summary</h2><div class="sum-row"><span>Subtotal</span><strong>' + fmt(sub) + '</strong></div>' +
        (c.coupon ? '<div class="sum-row"><span>Coupon ' + esc(c.coupon.code) + ' <button class="rm" type="button" data-coupon-rm>Remove</button></span><span>' + (c.coupon.freeShipping ? 'Free delivery' : '−' + fmt(c.discount)) + '</span></div>' :
          '<form data-coupon-form style="display:flex;gap:8px;margin:6px 0 10px"><input name="code" placeholder="Coupon code" aria-label="Coupon code" style="flex:1;min-width:0" maxlength="30"><button class="btn btn-outline" type="submit">Apply</button></form>') +
        ((cartMsg || c.couponError) ? '<p style="color:var(--err);font-size:14px;margin:0 0 10px">' + esc(cartMsg || c.couponError) + '</p>' : '') +
        '<div class="sum-row"><span>Delivery</span><span>Calculated at checkout</span></div>' +
        (free ? '<div class="free-bar"><i style="width:' + pct + '%"></i></div><p class="muted" style="font-size:14px;margin:0 0 14px">' + (sub >= free ? 'You get free delivery 🎉' : 'Add ' + fmt(free - sub) + ' more for free delivery') + '</p>' : '') +
        '<a class="btn btn-accent btn-block" href="checkout.html">Checkout</a><p class="center" style="margin:14px 0 0"><a class="link" href="shop.html">Continue shopping</a></p></aside></div>';
    };
    var act = function (p) { cartMsg = ''; return p.then(function (c) { setCart(c); renderCart(); }, function (e) { cartMsg = e.message; renderCart(); }); };
    cartRoot.addEventListener('click', function (e) {
      var rm = e.target.closest('[data-rm]'), d = e.target.closest('[data-d]');
      if (rm) act(api('/cart/items/' + rm.dataset.rm, 'DELETE'));
      if (d) { var id = d.parentNode.dataset.i, it = cartState.items.filter(function (x) { return String(x.id) === id; })[0]; if (it) act(api('/cart/items/' + id, 'PATCH', { qty: Math.max(1, Math.min(20, it.qty + (+d.dataset.d))) })); }
      if (e.target.closest('[data-coupon-rm]')) act(api('/cart/coupon', 'DELETE'));
    });
    cartRoot.addEventListener('submit', function (e) {
      var f = e.target.closest('[data-coupon-form]'); if (!f) return;
      e.preventDefault(); act(api('/cart/coupon', 'POST', { code: f.code.value }));
    });
    cartRoot.innerHTML = '<p class="muted center" style="padding:40px 0">Loading your bag…</p>';
    cartReady.then(function () { return refreshCart(); }).then(renderCart, function () { cartMsg = 'Could not load your bag.'; renderCart(); });
  }

  /* ---------- checkout ---------- */
  var ckForm = $('#checkoutForm');
  if (ckForm) {
    var dsel = $('#district', ckForm), errBox = $('#checkoutErr'), submitBtn = $('button[type=submit]', ckForm);
    dsel.innerHTML = V.districts.map(function (d) { return '<option' + (d === 'Dhaka' ? ' selected' : '') + '>' + esc(d) + '</option>'; }).join('');
    var showErr = function (m) { if (errBox) { errBox.textContent = m; errBox.hidden = !m; if (m) errBox.scrollIntoView({ block: 'center', behavior: 'smooth' }); } else if (m) toast(m); };
    var drawSum = function () {
      var c = cartState, ship = c.shipping || 0;
      $('#sumItems').innerHTML = c.items.map(function (i) { return '<div class="sum-row"><span>' + esc(i.name) + ' <small class="muted">× ' + i.qty + ' · ' + esc(i.size) + '</small></span><span>' + fmt(i.lineTotal) + '</span></div>'; }).join('') || '<p class="muted">Your bag is empty. <a class="link" href="shop.html">Shop shirts</a></p>';
      $('#sumSub').textContent = fmt(c.subtotal);
      var dr = $('#sumDiscRow'); if (dr) { dr.hidden = !c.coupon || !c.discount; $('#sumDisc').textContent = '−' + fmt(c.discount); }
      $('#sumShip').textContent = ship ? fmt(ship) : 'Free'; $('#sumTotal').textContent = fmt(c.total);
    };
    var requote = function () { return refreshCart(dsel.value).then(drawSum, function () {}); };
    dsel.addEventListener('change', requote);
    cartReady.then(requote).then(function () { if (cartState.items.length) vt('InitiateCheckout', trackPayload(cartState.items)); });
    api('/config').then(function (cfg) {
      $$('[data-wallet]', ckForm).forEach(function (n) { n.textContent = (cfg.wallets || {})[n.dataset.wallet] || n.textContent; });
      if (!cfg.cardEnabled) {
        var card = $('input[value=card]', ckForm); if (card) { card.disabled = true; var s = card.parentNode.querySelector('small'); if (s) s.textContent = 'Not available right now'; }
      }
    }, function () {});
    $$('input[name=pay]', ckForm).forEach(function (r) {
      r.addEventListener('change', function () { $$('.pay-note', ckForm).forEach(function (n) { n.classList.toggle('show', n.dataset.for === r.value); }); });
    });
    ckForm.addEventListener('submit', function (e) {
      e.preventDefault(); showErr('');
      if (!cartState.items.length) { showErr('Your bag is empty.'); return; }
      var ph = $('[name=phone]', ckForm).value.replace(/[\s-]/g, '');
      if (!/^(\+?88)?01[3-9]\d{8}$/.test(ph)) { $('#phoneErr').hidden = false; $('[name=phone]', ckForm).focus(); return; }
      $('#phoneErr').hidden = true;
      var method = $('input[name=pay]:checked', ckForm).value, pay = { method: method };
      if (method === 'bkash' || method === 'nagad') {
        pay.trxId = ($('[name=trx_' + method + ']', ckForm).value || '').trim();
        if (!pay.trxId) { showErr('Please enter your ' + (method === 'bkash' ? 'bKash' : 'Nagad') + ' transaction ID.'); $('[name=trx_' + method + ']', ckForm).focus(); return; }
      }
      var lines = cartState.items.slice();
      submitBtn.disabled = true; submitBtn.textContent = 'Placing order…';
      api('/checkout', 'POST', { name: $('[name=name]', ckForm).value, phone: ph, email: $('[name=email]', ckForm).value, district: dsel.value,
        address: $('[name=address]', ckForm).value, note: $('[name=note]', ckForm).value, payment: pay }).then(function (o) {
        store.set('velora_cart_count', 0);
        try { sessionStorage.setItem('velora_last_items', JSON.stringify(lines.map(function (i) { return { id: i.productId, name: i.name, price: i.unitPrice, qty: i.qty }; }))); } catch (x) {}
        location.href = o.redirectUrl || ('order-success.html?o=' + encodeURIComponent(o.orderNo) + '&t=' + encodeURIComponent(o.token));
      }, function (err) { showErr(err.message); submitBtn.disabled = false; submitBtn.textContent = 'Place order'; requote(); });
    });
  }

  /* ---------- order success ---------- */
  var okRoot = $('#successRoot');
  if (okRoot) {
    var qs = new URLSearchParams(location.search), okNo = qs.get('o'), okTok = qs.get('t');
    var payLabel = { cod: 'Cash on Delivery', bkash: 'bKash', nagad: 'Nagad', card: 'Card' };
    var renderOk = function (o) {
      $('#okNo').textContent = o.orderNo; $('#okTotal').textContent = fmt(o.total);
      $('#okPay').textContent = (payLabel[o.payment.method] || o.payment.method) + ' · ' + ({ paid: 'Paid', unpaid: o.payment.method === 'cod' ? 'Pay on delivery' : 'Not paid yet', verifying: 'Being verified', failed: 'Not completed', refunded: 'Refunded', partial_refund: 'Partly refunded' }[o.payment.status] || o.payment.status);
      $('#okAddr').textContent = o.customer.name + ', ' + o.customer.address + ', ' + o.customer.district + ' · ' + o.customer.phone;
      $('#okTrack').href = 'track-order.html?o=' + encodeURIComponent(o.orderNo) + '&t=' + encodeURIComponent(okTok);
      var box = $('#okState'); if (!box) { box = document.createElement('div'); box.id = 'okState'; box.style.margin = '0 0 20px'; $('#okTrack').parentNode.insertBefore(box, $('#okTrack')); }
      box.innerHTML = '';
      var line = function (t, bad) { var p = document.createElement('p'); p.textContent = t; if (bad) p.style.color = 'var(--err)'; box.appendChild(p); return p; };
      var m = o.payment.method, st = o.payment.status;
      if (o.status === 'Cancelled') line('This order was cancelled.', true);
      else if (m === 'cod') line('Please keep ' + fmt(o.total) + ' ready — you pay the rider in cash when your shirt arrives.');
      else if (st === 'paid') line('Payment received. Thank you!');
      else if (st === 'verifying') line('We received your ' + payLabel[m] + ' transaction ID' + (o.payment.trxId ? ' (' + o.payment.trxId + ')' : '') + '. Our team is verifying it and will confirm your order shortly.');
      else if (o.canResubmitTrx) {
        line('We could not verify that transaction ID. Please send ' + fmt(o.total) + ' and enter the correct ID:', true);
        var f = document.createElement('form'); f.style.cssText = 'display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:8px';
        f.innerHTML = '<input name="trx" placeholder="Transaction ID" aria-label="Transaction ID" style="max-width:240px" required><button class="btn btn-dark" type="submit">Submit</button>';
        var em = document.createElement('p'); em.style.color = 'var(--err)'; em.hidden = true;
        f.addEventListener('submit', function (ev) { ev.preventDefault(); api('/orders/' + encodeURIComponent(o.orderNo) + '/trx', 'POST', { token: okTok, trxId: f.trx.value }).then(renderOk, function (er) { em.textContent = er.message; em.hidden = false; }); });
        box.appendChild(f); box.appendChild(em);
      } else if (o.canRetryPayment) {
        line(st === 'failed' ? 'Your card payment was not completed.' : 'Your card payment is not finished yet.', true);
        var b = document.createElement('button'); b.className = 'btn btn-accent'; b.type = 'button'; b.textContent = 'Pay ' + fmt(o.total) + ' by card';
        var em2 = document.createElement('p'); em2.style.color = 'var(--err)'; em2.hidden = true;
        b.addEventListener('click', function () { b.disabled = true; api('/orders/' + encodeURIComponent(o.orderNo) + '/pay', 'POST', { token: okTok }).then(function (r) { location.href = r.redirectUrl; }, function (er) { em2.textContent = er.message; em2.hidden = false; b.disabled = false; }); });
        box.appendChild(b); box.appendChild(em2);
      }
      var placed = m === 'cod' || st === 'paid' || st === 'verifying';
      var done = store.get('velora_tracked', []);
      if (placed && done.indexOf(o.orderNo) < 0) {
        var items = o.items.map(function (i) { return { id: '', name: i.name, price: i.unitPrice, qty: i.qty }; });
        try { var saved = JSON.parse(sessionStorage.getItem('velora_last_items') || 'null'); if (saved) items = saved; } catch (x) {}
        vt('Purchase', { value: o.total, currency: 'BDT', ids: items.map(function (i) { return i.id; }), order_id: o.orderNo, items: items });
        done.push(o.orderNo); store.set('velora_tracked', done.slice(-30));
      }
    };
    if (!okNo || !okTok) okRoot.innerHTML = '<h1 style="font-family:var(--serif)">Order not found</h1><p class="muted">Open this page from your order confirmation, or use Track Order with your mobile number.</p><a class="btn btn-dark" href="track-order.html">Track an order</a>';
    else api('/orders/' + encodeURIComponent(okNo) + '?t=' + encodeURIComponent(okTok)).then(renderOk, function (e) {
      okRoot.innerHTML = '<h1 style="font-family:var(--serif)">Order not found</h1><p class="muted">' + esc(e.message) + '</p><a class="btn btn-dark" href="track-order.html">Track an order</a>';
    });
  }

  /* ---------- track order ---------- */
  var tf = $('#trackForm');
  if (tf) {
    var fdate = function (t) { return new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }); };
    var res = $('#trackResult');
    var draw = function (d) {
      var closed = d.stage < 0, c = d.courier;
      var payTxt = { paid: 'Paid', unpaid: d.payment.method === 'cod' ? 'Pay ' + fmt(d.total) + ' on delivery' : 'Awaiting payment', verifying: 'Payment being verified', failed: 'Payment not completed', refunded: 'Refunded', partial_refund: 'Partly refunded' }[d.payment.status] || '';
      var link = c && c.trackingUrl && /^https:\/\//.test(c.trackingUrl) ? ' · <a class="link" href="' + esc(c.trackingUrl) + '" target="_blank" rel="noopener">Courier tracking page</a>' : '';
      res.innerHTML = '<div class="box"><h2>Order ' + esc(d.orderNo) + ' <small class="muted" style="font-size:15px">· ' + esc(d.status) + '</small></h2>' +
        '<p class="muted">' + (c ? 'Courier: ' + esc(c.name) + (c.consignmentId ? ' · Tracking ID: ' + esc(c.consignmentId) : '') + link : 'A courier will be assigned once your order is packed.') +
        (c && c.eta ? '<br>Expected: ' + esc(c.eta) : '') + (c && c.riderName ? '<br>Rider: ' + esc(c.riderName) + (c.riderPhone ? ' · <a class="link" href="tel:' + esc(c.riderPhone) + '">' + esc(c.riderPhone) + '</a>' : '') : '') + '<br>' + esc(payTxt) + '</p>' +
        (closed ? '<p style="color:var(--err)"><b>This order was ' + esc(d.status.toLowerCase()) + '.</b></p>' :
          '<div class="steps">' + d.stages.map(function (n, i) { return '<div class="step ' + (i < d.stage ? 'done' : i === d.stage ? 'now' : '') + '"><i>' + (i < d.stage ? '✓' : i + 1) + '</i>' + esc(n) + '</div>'; }).join('') + '</div>') +
        '<ul class="timeline">' + d.events.map(function (e) { return '<li><time>' + fdate(e.at) + (e.location ? ' · ' + esc(e.location) : '') + '</time><span>' + esc(e.title) + (e.detail ? ' — ' + esc(e.detail) : '') + '</span></li>'; }).join('') + '</ul></div>';
    };
    var look = function (no, phone, token) {
      res.innerHTML = '<p class="muted">Looking up your order…</p>';
      api('/track', 'POST', { orderNo: no, phone: phone, token: token }).then(draw, function (e) { res.innerHTML = '<div class="box"><h2>Order not found</h2><p class="muted">' + esc(e.message) + '</p></div>'; });
    };
    tf.addEventListener('submit', function (e) { e.preventDefault(); look($('[name=order]', tf).value.trim(), $('[name=phone]', tf).value.trim(), null); });
    var tq = new URLSearchParams(location.search), preNo = tq.get('o'), preTok = tq.get('t');
    if (preNo) { $('[name=order]', tf).value = preNo; if (preTok) look(preNo, '', preTok); }
  }
})();
