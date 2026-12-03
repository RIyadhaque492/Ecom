'use strict';
const config = require('../config');
const sslcommerz = require('./sslcommerz');
const mock = require('./mock');

/** Real gateway wins when configured; the mock is only ever used when explicitly allowed (never in production by default). */
function active() {
  if (sslcommerz.configured()) return sslcommerz;
  if (config.payments.mock) return mock;
  return null;
}
module.exports = { active, sslcommerz, mock };
