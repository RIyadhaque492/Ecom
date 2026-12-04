'use strict';
/**
 * Development-only stand-in for a hosted card page. It never asks for or sees card numbers:
 * it just offers "succeed" / "fail" buttons so the whole order -> payment -> tracking flow can be tested.
 */
module.exports = {
  name: 'mock',
  async init({ payment, base }) {
    return { redirectUrl: `${base}/pay/mock/${encodeURIComponent(payment.gateway_tran_id)}` };
  }
};
