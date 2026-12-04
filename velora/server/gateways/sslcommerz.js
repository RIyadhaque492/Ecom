'use strict';
/**
 * SSLCommerz hosted-checkout adapter (cards, bKash, Nagad, banking through one gateway page).
 * Card details are entered on SSLCommerz's page only - they never touch this server.
 *
 * Flow: init() -> customer pays on GatewayPageURL -> gateway POSTs to /api/payments/sslcommerz/{success,fail,cancel}
 *       and /ipn -> we ALWAYS re-check the transaction server-to-server with validate() before marking anything paid.
 *
 * NOTE: written against SSLCommerz's documented v4 API. Run it against your sandbox credentials before going live.
 */
const config = require('../config');

const cfg = () => config.payments.sslcommerz;
const host = () => (cfg().sandbox ? 'https://sandbox.sslcommerz.com' : 'https://securepay.sslcommerz.com');

async function postForm(url, fields) {
  const res = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(), signal: AbortSignal.timeout(15000)
  });
  return res.json();
}

module.exports = {
  name: 'sslcommerz',
  configured: () => !!(cfg().storeId && cfg().storePass),

  async init({ order, payment, base, items }) {
    const body = await postForm(`${host()}/gwprocess/v4/api.php`, {
      store_id: cfg().storeId, store_passwd: cfg().storePass,
      total_amount: String(payment.amount), currency: 'BDT', tran_id: payment.gateway_tran_id,
      success_url: `${base}/api/payments/sslcommerz/success`, fail_url: `${base}/api/payments/sslcommerz/fail`,
      cancel_url: `${base}/api/payments/sslcommerz/cancel`, ipn_url: `${base}/api/payments/sslcommerz/ipn`,
      shipping_method: 'Courier', product_name: items.map((i) => i.name).join(', ').slice(0, 250),
      product_category: 'Clothing', product_profile: 'physical-goods',
      cus_name: order.customer_name, cus_email: order.email || 'noemail@velora.example', cus_add1: order.address.slice(0, 50),
      cus_city: order.district, cus_country: 'Bangladesh', cus_phone: order.phone,
      ship_name: order.customer_name, ship_add1: order.address.slice(0, 50), ship_city: order.district, ship_country: 'Bangladesh'
    });
    if (body.status !== 'SUCCESS' || !body.GatewayPageURL) throw new Error('Gateway refused the session: ' + (body.failedreason || 'unknown'));
    return { redirectUrl: body.GatewayPageURL };
  },

  /** Server-to-server check of a val_id received from the browser/IPN. Returns the gateway's verified facts. */
  async validate(valId) {
    const u = new URL(`${host()}/validator/api/validationserverAPI.php`);
    u.search = new URLSearchParams({ val_id: valId, store_id: cfg().storeId, store_passwd: cfg().storePass, format: 'json' }).toString();
    const res = await fetch(u, { signal: AbortSignal.timeout(15000) });
    const b = await res.json();
    return {
      valid: b.status === 'VALID' || b.status === 'VALIDATED',
      tranId: b.tran_id, amount: Number(b.currency_amount || b.amount), currency: b.currency_type || b.currency,
      ref: b.bank_tran_id || valId, method: b.card_issuer || b.card_type || ''
    };
  }
};
