'use strict';
const path = require('node:path');
const fs = require('node:fs');

// Minimal .env loader (no dependency). Real environment variables win.
(function loadEnv() {
  const f = path.resolve(__dirname, '..', '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const env = process.env;
const prod = env.NODE_ENV === 'production';
const root = path.resolve(__dirname, '..');

module.exports = {
  prod,
  root,
  port: Number(env.PORT) || 3000,
  publicDir: path.join(root, 'public'),
  // Neon / any PostgreSQL. When set, PostgreSQL is used; otherwise the local SQLite file below.
  databaseUrl: env.DATABASE_URL || '',
  dbFile: env.DB_FILE || path.join(root, 'data', 'velora.db'),
  // Public address of the site, e.g. https://velora.com.bd (needed for payment-gateway callbacks).
  baseUrl: (env.BASE_URL || '').replace(/\/+$/, ''),
  // true = always Secure, false = never, 'auto' (default) = Secure only when the request itself arrived over HTTPS
  cookieSecure: env.COOKIE_SECURE === '1' ? true : env.COOKIE_SECURE === '0' ? false : 'auto',
  rateLimitMultiplier: Number(env.RATE_LIMIT_MULTIPLIER) || 1,
  trustProxy: env.TRUST_PROXY === '1',
  admin: { email: (env.ADMIN_EMAIL || 'admin@velora.example').toLowerCase(), password: env.ADMIN_PASSWORD || '' },
  courierWebhookSecret: env.COURIER_WEBHOOK_SECRET || '',
  payments: {
    // The mock gateway lets you click through a fake "card page". NEVER enable it in production.
    mock: env.PAYMENT_MOCK === '1' || (!prod && env.PAYMENT_MOCK !== '0'),
    sslcommerz: {
      storeId: env.SSLCZ_STORE_ID || '',
      storePass: env.SSLCZ_STORE_PASSWORD || '',
      sandbox: env.SSLCZ_SANDBOX !== '0'
    }
  },
  defaults: {
    ship_dhaka: 70, ship_other: 130, free_over: 3000,
    bkash_number: env.BKASH_NUMBER || '01700-000000',
    nagad_number: env.NAGAD_NUMBER || '01700-000000',
    unpaid_card_expiry_min: 60
  }
};
